//! Talking to a workspace's remote: cloning, fetching and pushing.

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::path::Path;

use anyhow::{Context, Result};
use git2::{Oid, Repository};

use super::set_ref;

/// Opens the bare clone at `path`, cloning `url` first if it isn't there.
pub fn open_or_clone(path: &Path, url: &str) -> Result<Repository> {
    if path.exists() {
        return Repository::open_bare(path).with_context(|| format!("opening {}", path.display()));
    }
    let repo = Repository::init_bare(path)?;
    repo.remote_with_fetch("origin", url, "+refs/heads/*:refs/heads/*")?;
    Ok(repo)
}

/// How to authenticate to the remote: a GitHub App installation token, or
/// nothing for a remote that needs none.
pub type Token = Option<String>;

fn callbacks(token: &Token) -> git2::RemoteCallbacks<'_> {
    let mut callbacks = git2::RemoteCallbacks::new();
    if let Some(token) = token {
        callbacks
            .credentials(move |_, _, _| git2::Cred::userpass_plaintext("x-access-token", token));
    }
    callbacks
}

/// How to fetch: only the branches asked for, without the remote's tags.
fn fetching(token: &Token) -> git2::FetchOptions<'_> {
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks(token));
    options.download_tags(git2::AutotagOption::None);
    options
}

/// The remote repository said no or couldn't be reached. Unlike other
/// failures, the person committing is told this reason.
#[derive(Debug)]
pub enum RemoteError {
    /// The remote took the connection and refused the push (a hook, branch
    /// protection); the text is the remote's own.
    Refused(String),
    /// The remote is there but the branch isn't: deleted, or renamed.
    NoBranch(String),
    /// The remote couldn't be reached or didn't let the editor in.
    Unreachable(&'static str),
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => write!(f, "the repository refused the push: {reason}"),
            Self::NoBranch(branch) => write!(f, "the repository has no branch called {branch}"),
            Self::Unreachable(reason) => write!(f, "{reason}"),
        }
    }
}

impl std::error::Error for RemoteError {}

const UNREACHABLE: &str = "the repository couldn't be reached";
const NOT_FOUND: &str = "the repository wasn't found";
const NO_ACCESS: &str = "the editor was refused access to the repository";

/// A failed fetch or push, as a `RemoteError` when the remote is the cause.
/// The error's own text can name hosts and paths, so it only goes to the log.
fn remote_error(e: git2::Error, doing: &'static str) -> anyhow::Error {
    use git2::{ErrorClass, ErrorCode};
    // Over HTTP, a refusal only shows as the status code in the error's text.
    let status = |code: &str| {
        e.class() == ErrorClass::Http && e.message().ends_with(&format!("status code: {code}"))
    };
    let reason = match (e.code(), e.class()) {
        (ErrorCode::Auth, _) => NO_ACCESS,
        _ if status("401") || status("403") => NO_ACCESS,
        (ErrorCode::NotFound, ErrorClass::Repository | ErrorClass::Http) => NOT_FOUND,
        _ if status("404") => NOT_FOUND,
        (_, ErrorClass::Net | ErrorClass::Http | ErrorClass::Ssl | ErrorClass::Ssh) => UNREACHABLE,
        (_, ErrorClass::Os) => UNREACHABLE,
        _ => return anyhow::Error::new(e).context(doing),
    };
    tracing::warn!("{doing}: {e}");
    anyhow::Error::new(RemoteError::Unreachable(reason)).context(doing)
}

/// What a repository named for a new workspace turns out to be.
#[derive(Debug, PartialEq, Eq)]
pub enum Remote {
    Ready,
    /// No commits yet, on any branch.
    Empty,
    NoSuchBranch,
}

/// Asks the remote at `url` whether it has `branch`, without a clone.
pub fn check_remote(url: &str, branch: &str, token: &Token) -> Result<Remote> {
    let mut remote = git2::Remote::create_detached(url)?;
    let connection = connect(&mut remote, token)?;
    let names: Vec<_> = connection.list()?.iter().map(name_of).collect();
    let wanted = format!("refs/heads/{branch}");
    let is_branch = |name: &Option<&str>| name.is_none_or(|name| name.starts_with("refs/heads/"));
    Ok(if names.contains(&Some(&*wanted)) {
        Remote::Ready
    } else if names.iter().any(is_branch) {
        Remote::NoSuchBranch
    } else {
        Remote::Empty
    })
}

fn connect<'a, 'r>(
    remote: &'a mut git2::Remote<'r>,
    token: &'a Token,
) -> Result<git2::RemoteConnection<'r, 'a, 'a>> {
    remote
        .connect_auth(git2::Direction::Fetch, Some(callbacks(token)), None)
        .map_err(|e| remote_error(e, "looking at the remote"))
}

/// `None` if it isn't UTF-8, which git allows and `RemoteHead::name` panics on.
fn name_of<'a>(head: &'a git2::RemoteHead<'_>) -> Option<&'a str> {
    std::panic::catch_unwind(AssertUnwindSafe(|| head.name())).ok()
}

/// Brings `branch` up to date with the remote and answers with its newest commit.
/// Fails if the remote no longer has it.
pub fn fetch(repo: &Repository, branch: &str, token: &Token) -> Result<Oid> {
    fetch_if_there(repo, branch, token)?
        .ok_or_else(|| RemoteError::NoBranch(branch.to_owned()).into())
}

/// Like `fetch`, with `None` if the remote no longer has the branch. What was
/// fetched before is kept then, for reading.
///
/// Only that branch: a branch that was replaced on the remote by one inside it
/// (`x` by `x/y`) can't be fetched while the old one is still here, and would
/// fail the whole fetch. Tags likewise.
pub fn fetch_if_there(repo: &Repository, branch: &str, token: &Token) -> Result<Option<Oid>> {
    let name = format!("refs/heads/{branch}");
    let mut remote = repo.find_remote("origin")?;
    remote
        .fetch(
            &[format!("+{name}:{name}")],
            Some(&mut fetching(token)),
            None,
        )
        .map_err(|e| remote_error(e, "fetching from the remote"))?;
    // Git doesn't mind a branch that isn't there.
    let head = remote.list()?.iter().find(|h| name_of(h) == Some(&*name));
    Ok(head.map(git2::RemoteHead::oid))
}

/// Where the remote's other branches are kept, apart from the one the editor works on.
const OTHERS: &str = "refs/editor/branches/";

/// Brings the remote's branches other than `branch` up to date, for showing in
/// the history. Drops the ones that are gone first: a branch inside the name of
/// an old one (`x/y` after `x`) couldn't be stored beside it.
pub fn fetch_others(repo: &Repository, branch: &str, token: &Token) -> Result<()> {
    let mut remote = repo.find_remote("origin")?;
    let there: HashMap<String, Oid> = connect(&mut remote, token)?
        .list()?
        .iter()
        .filter_map(|head| Some((name_of(head)?.strip_prefix("refs/heads/")?, head.oid())))
        .filter(|(name, _)| *name != branch)
        .map(|(name, head)| (name.to_owned(), head))
        .collect();
    let here: HashMap<String, Oid> = other_branches(repo)?.into_iter().collect();
    for name in here.keys().filter(|name| !there.contains_key(*name)) {
        repo.find_reference(&format!("{OTHERS}{name}"))?.delete()?;
    }
    let changed: Vec<String> = there
        .iter()
        .filter(|(name, head)| here.get(*name) != Some(head))
        .map(|(name, _)| format!("+refs/heads/{name}:{OTHERS}{name}"))
        .collect();
    if changed.is_empty() {
        return Ok(());
    }
    remote
        .fetch(&changed, Some(&mut fetching(token)), None)
        .map_err(|e| remote_error(e, "fetching the other branches"))
}

/// The remote's other branches as last fetched, by name, with their newest commits.
pub fn other_branches(repo: &Repository) -> Result<Vec<(String, Oid)>> {
    let mut branches = Vec::new();
    for reference in repo.references_glob(&format!("{OTHERS}*"))? {
        let reference = reference?;
        let name = String::from_utf8_lossy(reference.name_bytes()).into_owned();
        if let (Some(name), Some(head)) = (name.strip_prefix(OTHERS), reference.target()) {
            branches.push((name.to_owned(), head));
        }
    }
    branches.sort();
    Ok(branches)
}

/// What is being pushed. The local branch only moves once the remote has it,
/// so nobody is shown a commit that then turns out not to exist.
const OUTGOING: &str = "refs/editor/outgoing";

/// Moves `branch` on the remote from the parent of `commit` to `commit`. Fails,
/// changing nothing, if the branch is anywhere else by now, or gone.
pub fn push(repo: &Repository, branch: &str, commit: Oid, token: &Token) -> Result<()> {
    set_ref(repo, OUTGOING, commit, "push")?;
    let parent = repo.find_commit(commit)?.parent_id(0)?;
    let mut rejected = None;
    let mut gone = false;
    // What the remote prints while it decides, such as a hook's explanation.
    let mut said = Vec::new();
    {
        let mut callbacks = callbacks(token);
        callbacks.push_update_reference(|_, status| {
            rejected = status.map(str::to_owned);
            Ok(())
        });
        // The remote refuses if the branch moves after this look at it.
        callbacks.push_negotiation(|updates| {
            let there = updates.first().map(git2::PushUpdate::src);
            if there == Some(parent) {
                return Ok(());
            }
            gone = there.is_some_and(|there| there.is_zero());
            Err(git2::Error::new(
                git2::ErrorCode::NotFastForward,
                git2::ErrorClass::Reference,
                "the branch has moved",
            ))
        });
        callbacks.sideband_progress(|text| {
            said.extend_from_slice(text);
            true
        });
        let mut options = git2::PushOptions::new();
        options.remote_callbacks(callbacks);
        let pushed = repo.find_remote("origin")?.push(
            &[format!("{OUTGOING}:refs/heads/{branch}")],
            Some(&mut options),
        );
        drop(options);
        if gone {
            return Err(RemoteError::NoBranch(branch.to_owned()).into());
        }
        pushed.map_err(|e| remote_error(e, "pushing to the remote"))?;
    }
    let Some(status) = rejected else {
        return set_ref(repo, &format!("refs/heads/{branch}"), commit, "push");
    };
    let said = String::from_utf8_lossy(&said).into_owned();
    let said: Vec<&str> = said
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let reason = if said.is_empty() {
        status
    } else {
        format!("{status} ({})", said.join(" "))
    };
    Err(RemoteError::Refused(reason).into())
}

#[cfg(test)]
mod tests {
    use super::super::{
        tests::{commit_all, edit, fixture, outside, put, start_session},
        *,
    };
    use super::*;

    /// What fetching says when the repository's host answers every request
    /// with this HTTP status.
    fn fetch_answered(status: &str) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/bmt/docs", listener.local_addr().unwrap());
        let response =
            format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let _ = stream.read(&mut [0; 4096]);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init_bare(dir.path()).unwrap();
        repo.remote("origin", &url).unwrap();
        let failed = fetch(&repo, "main", &None).unwrap_err();
        let remote = failed.downcast_ref::<RemoteError>();
        remote.map_or_else(
            || format!("not a remote error: {failed:#}"),
            ToString::to_string,
        )
    }

    #[test]
    fn a_repository_that_is_gone_or_closed_to_the_editor_says_which() {
        assert_eq!(fetch_answered("404 Not Found"), NOT_FOUND);
        assert_eq!(fetch_answered("403 Forbidden"), NO_ACCESS);
        assert_eq!(fetch_answered("401 Unauthorized"), NO_ACCESS);
        assert_eq!(fetch_answered("500 Internal Server Error"), UNREACHABLE);
    }

    #[test]
    fn push_fails_when_the_remote_moved_on() {
        let (_dir, remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        outside(&remote, &[put("other.typ", "x")]);

        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        let Ok(Some(commit)) = commit_all(&repo, session, "Mine") else {
            panic!("expected a commit");
        };
        assert!(push(&repo, "main", commit, &None).is_err());
        assert_eq!(branch_head(&repo, "main").unwrap(), base);
    }

    /// What others did to the branch after the last fetch stays done.
    #[test]
    fn push_never_brings_back_what_was_taken_off_the_remote() {
        let (_dir, remote, repo) = fixture();
        let first = branch_head(&repo, "main").unwrap();
        outside(&remote, &[put("secret.typ", "x")]);
        let removed = fetch(&repo, "main", &None).unwrap();
        let (session, _) = start_session(&repo);
        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        let Ok(Some(commit)) = commit_all(&repo, session, "Mine") else {
            panic!("expected a commit");
        };

        remote
            .reference("refs/heads/main", first, true, "force-push")
            .unwrap();
        assert!(push(&repo, "main", commit, &None).is_err());
        assert_eq!(branch_head(&remote, "main").unwrap(), first);

        let mut main = remote.find_reference("refs/heads/main").unwrap();
        main.delete().unwrap();
        let failed = push(&repo, "main", commit, &None).unwrap_err();
        assert!(matches!(
            failed.downcast_ref(),
            Some(RemoteError::NoBranch(_))
        ));
        assert!(branch_head(&remote, "main").is_err());
        assert_eq!(branch_head(&repo, "main").unwrap(), removed);
    }
}
