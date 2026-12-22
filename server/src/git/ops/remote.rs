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

/// The remote repository said no or couldn't be reached. Unlike other
/// failures, the person committing is told this reason.
#[derive(Debug)]
pub enum RemoteError {
    /// The remote took the connection and refused the push (a hook, branch
    /// protection); the text is the remote's own.
    Refused(String),
    /// The remote couldn't be reached or didn't let the editor in.
    Unreachable(&'static str),
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => write!(f, "the repository refused the push: {reason}"),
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
    let connection = remote
        .connect_auth(git2::Direction::Fetch, Some(callbacks(token)), None)
        .map_err(|e| remote_error(e, "looking at the remote"))?;
    let wanted = format!("refs/heads/{branch}");
    let mut found = Remote::Empty;
    for head in connection.list()? {
        // `name` panics on a name that isn't UTF-8, which git allows; the
        // branch asked for is another one.
        match std::panic::catch_unwind(AssertUnwindSafe(|| head.name())) {
            Ok(name) if name == wanted => return Ok(Remote::Ready),
            Ok(name) if !name.starts_with("refs/heads/") => {}
            _ => found = Remote::NoSuchBranch,
        }
    }
    Ok(found)
}

/// Brings `branch` up to date with the remote. Only that branch: a branch that
/// was replaced on the remote by one inside it (`x` by `x/y`) can't be fetched
/// while the old one is still here, and would fail the whole fetch. Tags likewise.
pub fn fetch(repo: &Repository, branch: &str, token: &Token) -> Result<()> {
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks(token));
    options.download_tags(git2::AutotagOption::None);
    repo.find_remote("origin")?
        .fetch(
            &[format!("+refs/heads/{branch}:refs/heads/{branch}")],
            Some(&mut options),
            None,
        )
        .map_err(|e| remote_error(e, "fetching from the remote"))
}

/// Where the remote's other branches are kept, apart from the one the editor works on.
const OTHERS: &str = "refs/editor/branches/";

/// Brings the remote's branches other than `branch` up to date, for showing in
/// the history. Drops the ones that are gone first: a branch inside the name of
/// an old one (`x/y` after `x`) couldn't be stored beside it.
pub fn fetch_others(repo: &Repository, branch: &str, token: &Token) -> Result<()> {
    let mut remote = repo.find_remote("origin")?;
    let mut there = HashMap::new();
    {
        let connection = remote
            .connect_auth(git2::Direction::Fetch, Some(callbacks(token)), None)
            .map_err(|e| remote_error(e, "looking at the remote"))?;
        for head in connection.list()? {
            // As in `check_remote`; a name that isn't UTF-8 is left out.
            let name = std::panic::catch_unwind(AssertUnwindSafe(|| head.name().to_owned()));
            if let Some(name) = name
                .ok()
                .as_deref()
                .and_then(|n| n.strip_prefix("refs/heads/"))
                && name != branch
            {
                there.insert(name.to_owned(), head.oid());
            }
        }
    }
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
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks(token));
    options.download_tags(git2::AutotagOption::None);
    remote
        .fetch(&changed, Some(&mut options), None)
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

/// Pushes `commit` as the new head of `branch`. Fails, changing nothing, if
/// the remote has moved on.
pub fn push(repo: &Repository, branch: &str, commit: Oid, token: &Token) -> Result<()> {
    set_ref(repo, OUTGOING, commit, "push")?;
    let mut rejected = None;
    // What the remote prints while it decides, such as a hook's explanation.
    let said = std::cell::RefCell::new(Vec::new());
    {
        let mut callbacks = callbacks(token);
        callbacks.push_update_reference(|_, status| {
            rejected = status.map(str::to_owned);
            Ok(())
        });
        callbacks.sideband_progress(|text| {
            said.borrow_mut().extend_from_slice(text);
            true
        });
        let mut options = git2::PushOptions::new();
        options.remote_callbacks(callbacks);
        repo.find_remote("origin")?
            .push(
                &[format!("{OUTGOING}:refs/heads/{branch}")],
                Some(&mut options),
            )
            .map_err(|e| remote_error(e, "pushing to the remote"))?;
    }
    let Some(status) = rejected else {
        return set_ref(repo, &format!("refs/heads/{branch}"), commit, "push");
    };
    let said = String::from_utf8_lossy(&said.into_inner()).into_owned();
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
        tests::{author, fixture, put, start_session},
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
        commit_changes(
            &remote,
            "refs/heads/main",
            &[put("other.typ", "x")],
            &author(),
            "outside",
        )
        .unwrap();

        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        let tip = ref_head(&repo, &session).unwrap();
        let Squash::Committed(commit) =
            squash(&repo, "main", base, tip, &author(), "Mine", &[], &[]).unwrap()
        else {
            panic!("expected a commit");
        };
        assert!(push(&repo, "main", commit, &None).is_err());
        assert_eq!(branch_head(&repo, "main").unwrap(), base);
    }
}
