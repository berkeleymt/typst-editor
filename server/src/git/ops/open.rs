//! A session's uncommitted changes, as a commit that is still open. It is
//! always made in one shape:
//!
//! ```text
//! main's commit  <-  base  <-  open commit
//! ```
//!
//! The base is what the changes are counted against: main's files, except that
//! those the session changed are as they were before main changed them too.
//! Changing a file replaces the open commit, never what it is based on.

use anyhow::{Context, Result, ensure};
use git2::{Commit, Oid, Repository, Tree};
use uuid::Uuid;

use super::{Author, delete_ref, editor_signature, set_ref, signature};

/// The summary of every base commit.
const BASE: &str = "Session base";

/// The summary of every open commit.
const OPEN: &str = "Uncommitted changes";

/// A session's open commit and the two it stands on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Open {
    /// The default branch's commit, as last merged in.
    pub main: Oid,
    pub base: Oid,
    pub id: Oid,
}

impl Open {
    /// The open commit `id`. Refuses any other commit.
    pub fn read(repo: &Repository, id: Oid) -> Result<Self> {
        let only_parent = |commit: Oid| -> Result<Oid> {
            let commit = repo.find_commit(commit)?;
            ensure!(commit.parent_count() == 1, "{} is a merge", commit.id());
            Ok(commit.parent_id(0)?)
        };
        let read = || {
            let base = only_parent(id)?;
            ensure!(is_base(&repo.find_commit(base)?)?, "{base} isn't a base");
            let main = only_parent(base)?;
            ensure!(!is_base(&repo.find_commit(main)?)?, "{main} is a base");
            Ok(Self { main, base, id })
        };
        read().with_context(|| format!("{id} isn't a session's open commit"))
    }

    /// An open commit with no changes on top of the default branch's `main`.
    pub fn new(repo: &Repository, main: Oid) -> Result<Self> {
        let main = repo.find_commit(main)?;
        let tree = main.tree()?;
        Self::on(repo, &main, &[], &tree, &tree)
    }

    /// The open commit with `files`, on a new base on `main` with `base_files`.
    pub(super) fn on(
        repo: &Repository,
        main: &Commit,
        marks: &[(String, String)],
        base_files: &Tree,
        files: &Tree,
    ) -> Result<Self> {
        let sig = editor_signature()?;
        let message = base_message(marks);
        let base = repo.commit(None, &sig, &sig, &message, base_files, &[main])?;
        let id = repo.commit(None, &sig, &sig, OPEN, files, &[&repo.find_commit(base)?])?;
        Ok(Self {
            main: main.id(),
            base,
            id,
        })
    }

    /// The same with `files` instead; itself if it has those already.
    pub(super) fn amended(self, repo: &Repository, files: &Tree, author: &Author) -> Result<Self> {
        if files.id() == repo.find_commit(self.id)?.tree_id() {
            return Ok(self);
        }
        let sig = signature(author)?;
        let base = repo.find_commit(self.base)?;
        let id = repo.commit(None, &sig, &sig, OPEN, files, &[&base])?;
        Ok(Self { id, ..self })
    }
}

/// Whether `commit` was made as a base. Commits on the default branch are by
/// the people who made them, not the editor.
fn is_base(commit: &Commit) -> Result<bool> {
    Ok(commit.summary().ok().flatten() == Some(BASE)
        && commit.author().email_bytes() == editor_signature()?.email_bytes())
}

/// Marks, in a base's message, a file that the base has with changes from
/// both sides already in it: `Started-from: <version on the branch> <path>`.
const STARTED_FROM: &str = "Started-from: ";

/// The base commit's marks, as `(version, path)`.
pub(super) fn started_from_marks(repo: &Repository, base: Oid) -> Result<Vec<(String, String)>> {
    let commit = repo.find_commit(base)?;
    let message = commit.message().unwrap_or_default();
    Ok(message
        .lines()
        .filter_map(|line| line.strip_prefix(STARTED_FROM)?.split_once(' '))
        .map(|(version, path)| (version.to_owned(), path.to_owned()))
        .collect())
}

fn base_message(marks: &[(String, String)]) -> String {
    let marks = marks
        .iter()
        .map(|(version, path)| format!("\n{STARTED_FROM}{version} {path}"));
    format!("{BASE}\n{}", marks.collect::<String>())
}

/// Git may delete commits that nothing names, so each open commit has a ref:
/// `refs/editor/open/<session>/<commit>`. Never pushed.
const KEPT: &str = "refs/editor/open/";

fn kept_ref(session: Uuid, open: Oid) -> String {
    format!("{KEPT}{session}/{open}")
}

/// Makes git keep a session's open commit.
pub fn keep_open(repo: &Repository, session: Uuid, open: Oid) -> Result<()> {
    set_ref(repo, &kept_ref(session, open), open, "open commit")
}

/// Lets git delete an open commit that the session has moved on from.
pub fn let_go(repo: &Repository, session: Uuid, open: Oid) -> Result<()> {
    delete_ref(repo, &kept_ref(session, open))
}

/// Where a session's autosaves were before it had an open commit.
const AUTOSAVES: &str = "refs/editor/sessions/";

/// Removes the refs of open commits other than `used`, given as `(session,
/// open commit)`, which a server that died left. Returns how many there were.
pub fn remove_unused(repo: &Repository, used: &[(Uuid, Oid)]) -> Result<usize> {
    let used: Vec<String> = used.iter().map(|(s, open)| kept_ref(*s, *open)).collect();
    let mut unused = Vec::new();
    for pattern in [KEPT, AUTOSAVES] {
        for reference in repo.references_glob(&format!("{pattern}*"))? {
            let name = String::from_utf8_lossy(reference?.name_bytes()).into_owned();
            if !used.contains(&name) {
                unused.push(name);
            }
        }
    }
    for name in &unused {
        delete_ref(repo, name)?;
    }
    Ok(unused.len())
}

/// The open commit of a session from before there were any. It had one commit
/// per autosave on the ref `autosaves`, on top of the commit its changes were
/// counted against. That one is the default branch's own or made on top of it,
/// each time main moved or a conflict was settled. `recorded` is what the
/// database has for it, which can be one behind if the server died in between.
pub fn from_autosaves(repo: &Repository, autosaves: &str, recorded: Oid) -> Result<Open> {
    let newest = repo.find_reference(autosaves)?.peel_to_commit()?;
    let mut base = newest.clone();
    while base.id() != recorded && base.summary().ok().flatten() == Some("Autosave") {
        base = base.parent(0)?;
    }
    let mut main = base.clone();
    while is_base(&main)? {
        main = main.parent(0)?;
    }
    let marks = if base.id() == main.id() {
        Vec::new()
    } else {
        started_from_marks(repo, base.id())?
    };
    Open::on(repo, &main, &marks, &base.tree()?, &newest.tree()?)
}
