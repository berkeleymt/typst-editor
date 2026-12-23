//! Files that something replaced as a whole, such as restoring an older version.
//! What was there is kept as a commit on top of the default branch's: that
//! commit's files with these in their place, by whoever replaced them. So it
//! is read and restored like any other commit.

use std::sync::Arc;

use anyhow::{Context, Result};
use git2::{Commit, FileMode, Oid, Repository, Signature, Time};
use uuid::Uuid;

use super::{
    Author, ChangesCache, Entry, Open, file_entry, mode_for_content, set_ref, settled::SETTLED,
    tree_of, with_entries, with_trailers,
};

/// Names a file that was replaced. One that is the same on the default branch
/// isn't among the commit's changes, so the commit has to say so.
pub(super) const REPLACED_TRAILER: &str = "Replaced: ";
/// The id of whoever replaced them.
pub(super) const BY_TRAILER: &str = "Replaced-by: ";
/// The id of the saved version in Postgres that the commit was made from.
const SAVED_VERSION_TRAILER: &str = "Saved-version: ";

/// Git may delete commits that nothing names, so each has a ref:
/// `refs/editor/replaced/<session>/<commit>`. Never pushed, nor removed.
const REPLACED: &str = "refs/editor/replaced/";

/// Files as they were before something replaced them.
#[derive(Debug)]
pub struct Replaced {
    pub commit: Oid,
    /// The session it happened in.
    pub session: Uuid,
    pub paths: Vec<String>,
    /// Whose action replaced them.
    pub name: String,
    /// The id of their account.
    pub user: String,
    /// The saved version it was made from, if it is that old.
    pub saved_version: Option<Uuid>,
    /// Seconds since the Unix epoch.
    pub time: i64,
    pub summary: String,
}

/// Whoever replaced files: how git names them, and the id of their account,
/// which stays when their name or email changes.
#[derive(Clone, Copy)]
pub struct By<'a> {
    pub author: &'a Author,
    pub user: &'a str,
}

/// Keeps `files` of the session, which are about to be replaced `by` someone.
/// Returns the commit that has them; `None` if there are none.
pub fn keep_replaced(
    repo: &Repository,
    session: Uuid,
    open: Open,
    files: Vec<(String, Entry)>,
    by: By,
) -> Result<Option<Oid>> {
    if files.is_empty() {
        return Ok(None);
    }
    let main = repo.find_commit(open.main)?;
    let at = super::editor_signature()?.when();
    Ok(Some(keep(repo, session, Some(&main), files, by, at, None)?))
}

/// A version of a file from when they were in Postgres. That had neither the
/// commit it was on nor whether the file could be run.
pub struct SavedVersion {
    pub id: Uuid,
    pub path: String,
    pub content: Vec<u8>,
}

/// Keeps a saved version as a commit of its own, with nothing else in it.
pub fn keep_saved_version(
    repo: &Repository,
    session: Uuid,
    saved: SavedVersion,
    by: By,
    at: Time,
) -> Result<Oid> {
    let entry = (repo.blob(&saved.content)?, FileMode::Blob.into());
    let files = vec![(saved.path, entry)];
    keep(repo, session, None, files, by, at, Some(saved.id))
}

fn keep(
    repo: &Repository,
    session: Uuid,
    main: Option<&Commit>,
    files: Vec<(String, Entry)>,
    by: By,
    at: Time,
    saved_version: Option<Uuid>,
) -> Result<Oid> {
    let paths: Vec<String> = files.iter().map(|(path, _)| path.clone()).collect();
    let summary = saved_summary(&paths).context("nothing was replaced")?;
    let mut trailers: Vec<String> = paths
        .iter()
        .map(|path| format!("{REPLACED_TRAILER}{}", quoted(path)))
        .collect();
    trailers.push(format!("{BY_TRAILER}{}", quoted(by.user)));
    trailers.extend(saved_version.map(|id| format!("{SAVED_VERSION_TRAILER}{id}")));
    let files: Vec<_> = files
        .into_iter()
        .map(|(path, entry)| (path, Some(entry)))
        .collect();
    let before = match main {
        Some(main) => main.tree()?,
        None => repo.find_tree(repo.treebuilder(None)?.write()?)?,
    };
    let tree = with_entries(repo, before, &files)?;
    let sig = Signature::new(&by.author.name, &by.author.email, &at)?;
    let message = with_trailers(&summary, &trailers);
    let parents: Vec<&Commit> = main.into_iter().collect();
    let commit = repo.commit(None, &sig, &sig, &message, &tree, &parents)?;
    set_ref(repo, &replaced_ref(session, commit), commit, "replaced")?;
    Ok(commit)
}

fn replaced_ref(session: Uuid, commit: Oid) -> String {
    format!("{REPLACED}{session}/{commit}")
}

impl Replaced {
    /// The file `path` in it, to put in the place of what is at `at` in the
    /// commit `now`. `None` for any file that wasn't replaced: the rest of the
    /// commit is main as it was, which can have been taken off the branch since.
    pub fn entry(
        &self,
        repo: &Repository,
        path: &str,
        now: Oid,
        at: &str,
    ) -> Result<Option<Entry>> {
        if !self.has(path) {
            return Ok(None);
        }
        let entry = file_entry(repo, self.commit, path)?;
        // Nobody knows whether it could be run, so that stays as it is.
        let is_old = self.saved_version.is_some();
        entry
            .map(|(id, mode)| {
                let mode = match is_old {
                    true => mode_for_content(&tree_of(repo, now)?, at).into(),
                    false => mode,
                };
                Ok((id, mode))
            })
            .transpose()
    }

    /// Whether this file was replaced.
    pub fn has(&self, path: &str) -> bool {
        self.paths.iter().any(|replaced| replaced == path)
    }
}

/// What history calls the commit with these replaced files; `None` without any.
pub(super) fn saved_summary(paths: &[String]) -> Option<String> {
    match paths {
        [] => None,
        [path] => Some(format!("Saved copy of {}", quoted(path))),
        _ => Some(format!("Saved copies of {} files", paths.len())),
    }
}

/// Whether `commit` has the replaced files of one of these sessions, or its
/// side of a settled conflict.
fn is_replaced(repo: &Repository, sessions: &[Uuid], commit: Oid) -> bool {
    let mut names = sessions
        .iter()
        .flat_map(|session| [REPLACED, SETTLED].map(|kind| format!("{kind}{session}/{commit}")));
    names.any(|name| repo.refname_to_id(&name).is_ok())
}

/// All that was ever replaced in the workspace, in no order.
pub fn all_replaced(repo: &Repository, known: &ChangesCache) -> Result<Vec<Arc<Replaced>>> {
    let mut all = Vec::new();
    for kind in [REPLACED, SETTLED] {
        let mut references = repo.references_glob(&format!("{kind}*"))?;
        for name in references.names() {
            let name = name?;
            let (session, commit) = name
                .strip_prefix(kind)
                .and_then(|name| name.split_once('/'))
                .with_context(|| format!("{name} isn't the ref of a replaced file"))?;
            let (session, commit) = (Uuid::parse_str(session)?, Oid::from_str(commit)?);
            let replaced = known.replaced(commit, || read(repo, session, commit))?;
            // Settling a conflict by keeping our side replaces nothing.
            if !replaced.paths.is_empty() {
                all.push(replaced);
            }
        }
    }
    Ok(all)
}

/// The replaced files that `commit` has.
pub fn replaced(repo: &Repository, sessions: &[Uuid], commit: Oid) -> Result<Option<Replaced>> {
    let mut sessions = sessions.iter();
    let session = sessions.find(|session| is_replaced(repo, &[**session], commit));
    session
        .map(|session| read(repo, *session, commit))
        .transpose()
}

fn read(repo: &Repository, session: Uuid, commit: Oid) -> Result<Replaced> {
    let commit = repo.find_commit(commit)?;
    let by = commit.author();
    let message = commit.message()?;
    let paths = message
        .lines()
        .filter_map(|line| line.strip_prefix(REPLACED_TRAILER));
    let find = |key: &str| message.lines().find_map(|line| line.strip_prefix(key));
    let saved_version = find(SAVED_VERSION_TRAILER).map(Uuid::parse_str);
    Ok(Replaced {
        commit: commit.id(),
        session,
        paths: paths.map(unquoted).collect(),
        name: by.name().unwrap_or("Unknown").to_owned(),
        user: find(BY_TRAILER).map(unquoted).unwrap_or_default(),
        saved_version: saved_version.transpose()?,
        time: commit.time().seconds(),
        summary: message.lines().next().unwrap_or_default().to_owned(),
    })
}

/// `path` on one line: as JSON if it has line breaks, or could be taken for that.
pub(super) fn quoted(path: &str) -> String {
    if path.starts_with('"') || path.contains(char::is_control) {
        serde_json::Value::from(path).to_string()
    } else {
        path.to_owned()
    }
}

pub(super) fn unquoted(path: &str) -> String {
    serde_json::from_str(path)
        .ok()
        .filter(|_| path.starts_with('"'))
        .unwrap_or_else(|| path.to_owned())
}
