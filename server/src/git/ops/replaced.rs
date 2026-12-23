//! Files that something replaced as a whole, such as restoring an older version.
//! What was there is kept as a commit on top of the default branch's: that
//! commit's files with these in their place, by whoever replaced them. So it
//! is read and restored like any other commit.

use std::sync::Arc;

use anyhow::{Context, Result};
use git2::{Oid, Repository, Signature, Time};
use uuid::Uuid;

use super::{Author, ChangesCache, Entry, Open, set_ref, tree_of, with_entries, with_trailers};

/// Names a file that was replaced. One that is the same on the default branch
/// isn't among the commit's changes, so the commit has to say so.
const REPLACED_TRAILER: &str = "Replaced: ";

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
    pub email: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
    pub summary: String,
}

/// Keeps `files` of the session, which are about to be replaced `by` someone.
/// Returns the commit that has them; `None` if there are none.
pub fn keep_replaced(
    repo: &Repository,
    session: Uuid,
    open: Open,
    files: Vec<(String, Entry)>,
    by: &Author,
) -> Result<Option<Oid>> {
    keep_replaced_at(
        repo,
        session,
        open,
        files,
        by,
        super::editor_signature()?.when(),
    )
}

/// The same for files that were replaced at another time.
pub fn keep_replaced_at(
    repo: &Repository,
    session: Uuid,
    open: Open,
    files: Vec<(String, Entry)>,
    by: &Author,
    at: Time,
) -> Result<Option<Oid>> {
    let summary = match files.as_slice() {
        [] => return Ok(None),
        [(path, _)] => format!("Saved copy of {}", quoted(path)),
        _ => format!("Saved copies of {} files", files.len()),
    };
    let trailers: Vec<String> = files
        .iter()
        .map(|(path, _)| format!("{REPLACED_TRAILER}{}", quoted(path)))
        .collect();
    let files: Vec<_> = files
        .into_iter()
        .map(|(path, entry)| (path, Some(entry)))
        .collect();
    let tree = with_entries(repo, tree_of(repo, open.main)?, &files)?;
    let sig = Signature::new(&by.name, &by.email, &at)?;
    let main = repo.find_commit(open.main)?;
    let message = with_trailers(&summary, &trailers);
    let commit = repo.commit(None, &sig, &sig, &message, &tree, &[&main])?;
    set_ref(repo, &replaced_ref(session, commit), commit, "replaced")?;
    Ok(Some(commit))
}

fn replaced_ref(session: Uuid, commit: Oid) -> String {
    format!("{REPLACED}{session}/{commit}")
}

/// Whether `commit` has the replaced files of one of these sessions.
pub fn is_replaced(repo: &Repository, sessions: &[Uuid], commit: Oid) -> bool {
    let mut names = sessions
        .iter()
        .map(|session| replaced_ref(*session, commit));
    names.any(|name| repo.refname_to_id(&name).is_ok())
}

/// All that was ever replaced in the workspace, in no order.
pub fn all_replaced(repo: &Repository, known: &ChangesCache) -> Result<Vec<Arc<Replaced>>> {
    let mut references = repo.references_glob(&format!("{REPLACED}*"))?;
    let mut all = Vec::new();
    for name in references.names() {
        let name = name?;
        let (session, commit) = name
            .strip_prefix(REPLACED)
            .and_then(|name| name.split_once('/'))
            .with_context(|| format!("{name} isn't the ref of a replaced file"))?;
        let (session, commit) = (Uuid::parse_str(session)?, Oid::from_str(commit)?);
        all.push(known.replaced(commit, || read(repo, session, commit))?);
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
    Ok(Replaced {
        commit: commit.id(),
        session,
        paths: paths.map(unquoted).collect(),
        name: by.name().unwrap_or("Unknown").to_owned(),
        email: by.email().unwrap_or_default().to_owned(),
        time: commit.time().seconds(),
        summary: message.lines().next().unwrap_or_default().to_owned(),
    })
}

/// `path` on one line: as JSON if it has line breaks, or could be taken for that.
fn quoted(path: &str) -> String {
    if path.starts_with('"') || path.contains(char::is_control) {
        serde_json::Value::from(path).to_string()
    } else {
        path.to_owned()
    }
}

fn unquoted(path: &str) -> String {
    serde_json::from_str(path)
        .ok()
        .filter(|_| path.starts_with('"'))
        .unwrap_or_else(|| path.to_owned())
}
