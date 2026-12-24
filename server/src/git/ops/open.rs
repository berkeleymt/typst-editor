//! A session's uncommitted changes, as a commit that is still open. It is
//! always made in one shape:
//!
//! ```text
//! main's commit  <-  base  <-  open commit
//! ```
//!
//! The base is what the changes are counted against: main's files, except that
//! what clashes is as it was before main changed it. So the conflicts are where
//! the base differs from main (see `onto`).
//! Changing a file replaces the open commit, never what it is based on.

use std::collections::BTreeSet;

use anyhow::{Context, Result, ensure};
use git2::{Commit, Oid, Repository, Tree};
use uuid::Uuid;

use super::{
    Author, Documents, Entry, delete_ref, editor_signature,
    likeness::{Files, files_in},
    onto::move_onto,
    set_ref, signature, tree_of, with_entries,
};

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
        Self::on(repo, &main, &tree, &tree)
    }

    /// The open commit with `files`, on a new base on `main` with `base_files`.
    pub(super) fn on(
        repo: &Repository,
        main: &Commit,
        base_files: &Tree,
        files: &Tree,
    ) -> Result<Self> {
        let sig = editor_signature()?;
        let base = repo.commit(None, &sig, &sig, BASE, base_files, &[main])?;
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

impl Open {
    /// Moves the open commit onto `main`: what merges comes in, and what clashes
    /// stays as a conflict. On the commit it is on already, this drops what is no
    /// longer a change or a conflict. `documents` are the files that have one;
    /// also answers with what became of those, and of the changed files' names.
    pub fn onto(
        self,
        repo: &Repository,
        main: Oid,
        documents: &BTreeSet<String>,
    ) -> Result<(Self, Documents)> {
        let (base, ours) = (tree_of(repo, self.base)?, tree_of(repo, self.id)?);
        self.rebuilt(repo, main, &base, &ours, documents)
    }

    /// The same for an open commit with other files, compared against `base`.
    pub(super) fn rebuilt(
        self,
        repo: &Repository,
        main: Oid,
        base: &Tree,
        ours: &Tree,
        documents: &BTreeSet<String>,
    ) -> Result<(Self, Documents)> {
        let main_commit = repo.find_commit(main)?;
        let main_tree = main_commit.tree()?;
        let is_same = |base: &Tree, ours: &Tree| -> Result<bool> {
            Ok(main == self.main
                && base.id() == tree_of(repo, self.base)?.id()
                && ours.id() == tree_of(repo, self.id)?.id())
        };
        // Usual while people type, and there is nothing to merge then.
        if base.id() == main_tree.id() {
            let open = if is_same(base, ours)? {
                self
            } else {
                Self::on(repo, &main_commit, base, ours)?
            };
            return Ok((open, Documents::new()));
        }
        let main_files = files_in(repo, &main_tree)?;
        let moved = move_onto(
            repo,
            &files_in(repo, base)?,
            &main_files,
            &files_in(repo, ours)?,
            documents,
        )?;
        // Written as what differs from main, so that what `files_in` leaves out
        // is as on main.
        let write = |files: &Files| -> Result<Tree> {
            let gone = main_files.keys().filter(|path| !files.contains_key(*path));
            let put = files
                .iter()
                .filter(|(path, entry)| main_files.get(*path) != Some(*entry));
            let differ: Vec<(String, Option<Entry>)> = gone
                .map(|path| (path.clone(), None))
                .chain(put.map(|(path, entry)| (path.clone(), Some(*entry))))
                .collect();
            with_entries(repo, main_tree.clone(), &differ)
        };
        let (base, ours) = (write(&moved.base)?, write(&moved.ours)?);
        let open = if is_same(&base, &ours)? {
            self
        } else {
            Self::on(repo, &main_commit, &base, &ours)?
        };
        Ok((open, moved.documents))
    }
}

/// Whether `commit` was made as a base. Commits on the default branch are by
/// the people who made them, not the editor.
fn is_base(commit: &Commit) -> Result<bool> {
    Ok(commit.summary().ok().flatten() == Some(BASE)
        && commit.author().email_bytes() == editor_signature()?.email_bytes())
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
    Open::on(repo, &main, &base.tree()?, &newest.tree()?)
}
