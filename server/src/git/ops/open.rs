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
//!
//! The open commit has a second parent that says which file is which, and has
//! the versions that clash of files that show conflicts, and our sides of settled
//! ones (see `held`).

use anyhow::{Context, Result, ensure};
use git2::{Commit, Oid, Repository, Signature, Tree};
use uuid::Uuid;

use super::{
    Author, Entry, FileIds, delete_ref, editor_signature,
    held::{self, Held},
    likeness::{Files, Likeness, files_in},
    onto::move_onto,
    sent::forget_sent,
    set_ref,
    settled::{Waiting, is_in},
    signature, tree_of, with_entries,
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
    /// The commit that keeps its files' ids and conflicts. Only one from before
    /// files had ids can be without.
    side: Option<Oid>,
}

impl Open {
    /// The open commit `id`. Refuses any other commit.
    pub fn read(repo: &Repository, id: Oid) -> Result<Self> {
        let open = Self::read_old(repo, id)?;
        open.file_ids(repo)?;
        Ok(open)
    }

    /// The same, also for one from before files had ids.
    pub fn read_old(repo: &Repository, id: Oid) -> Result<Self> {
        let only_parent = |commit: Oid| -> Result<Oid> {
            let commit = repo.find_commit(commit)?;
            ensure!(commit.parent_count() == 1, "{} is a merge", commit.id());
            Ok(commit.parent_id(0)?)
        };
        let read = || {
            let open = repo.find_commit(id)?;
            ensure!((1..=2).contains(&open.parent_count()), "{id} has no base");
            let base = open.parent_id(0)?;
            let side = open.parent_ids().nth(1);
            side.map(|side| held::read(repo, side)).transpose()?;
            ensure!(is_base(&repo.find_commit(base)?)?, "{base} isn't a base");
            let main = only_parent(base)?;
            ensure!(!is_base(&repo.find_commit(main)?)?, "{main} is a base");
            Ok(Self {
                main,
                base,
                id,
                side,
            })
        };
        read().with_context(|| format!("{id} isn't a session's open commit"))
    }

    /// An open commit with no changes on top of the default branch's `main`.
    pub fn new(repo: &Repository, main: Oid) -> Result<Self> {
        let main = repo.find_commit(main)?;
        let tree = main.tree()?;
        Self::on(repo, &main, &tree, &tree, FileIds::default(), &[], &[])
    }

    /// The open commit with `files`, on a new base on `main` with `base_files`.
    /// The files are those that have `ids`; what has none there is a new one.
    pub(super) fn on(
        repo: &Repository,
        main: &Commit,
        base_files: &Tree,
        files: &Tree,
        ids: FileIds,
        held: &[Held],
        waiting: &[Waiting],
    ) -> Result<Self> {
        let sig = editor_signature()?;
        let base = repo.commit(None, &sig, &sig, BASE, base_files, &[main])?;
        let ids = ids.matched(&files_in(repo, base_files)?, &files_in(repo, files)?);
        let side = held::write(repo, &ids, held, waiting)?;
        Self::over(repo, main.id(), base, files, &sig, side)
    }

    fn over(
        repo: &Repository,
        main: Oid,
        base: Oid,
        files: &Tree,
        sig: &Signature,
        side: Oid,
    ) -> Result<Self> {
        let parents = [&repo.find_commit(base)?, &repo.find_commit(side)?];
        let id = repo.commit(None, sig, sig, OPEN, files, &parents)?;
        Ok(Self {
            main,
            base,
            id,
            side: Some(side),
        })
    }

    /// The same with `files` instead, where `rename` says which were renamed;
    /// itself if it has those already.
    pub(super) fn amended(
        self,
        repo: &Repository,
        files: &Tree,
        rename: impl FnOnce(&mut FileIds),
        author: &Author,
    ) -> Result<Self> {
        if files.id() == tree_of(repo, self.id)?.id() {
            return Ok(self);
        }
        let had = self.file_ids(repo)?;
        let mut ids = had.clone();
        rename(&mut ids);
        let base = files_in(repo, &tree_of(repo, self.base)?)?;
        let ids = ids.matched(&base, &files_in(repo, files)?);
        let held = held::renamed(self.all_held(repo)?, &had, &ids);
        let side = held::write(repo, &ids, &held, &self.waiting_on(repo, self.main, &ids)?)?;
        Self::over(repo, self.main, self.base, files, &signature(author)?, side)
    }

    /// Which file is which.
    pub fn file_ids(self, repo: &Repository) -> Result<FileIds> {
        let ids = self.side.map(|side| held::read_ids(repo, side));
        let ids = ids.transpose()?.flatten();
        ids.with_context(|| format!("the files of {} have no ids", self.id))
    }

    /// The open commit of a session from before files had ids. The files that have
    /// `documents` get the ids of those, and what was renamed is told by what is in it.
    pub fn with_ids(self, repo: &Repository, documents: &[(Uuid, String)]) -> Result<Self> {
        let (base_tree, tree) = (tree_of(repo, self.base)?, tree_of(repo, self.id)?);
        let (base, ours) = (files_in(repo, &base_tree)?, files_in(repo, &tree)?);
        let mut ids = FileIds::default();
        for (id, path) in documents {
            ids.set_path(*id, Some(path.clone()));
        }
        let all = base.keys().map(String::as_str).collect();
        for (from, to) in Likeness::new(repo).moves(&base, &ours, &all)? {
            if !ours.contains_key(from) && !base.contains_key(to) {
                let id = ids.at(to).unwrap_or_else(Uuid::new_v4);
                ids.set_path(id, Some(to.to_owned()));
                ids.set_base(id, Some(from.to_owned()));
            }
        }
        let side = held::write(repo, &ids.matched(&base, &ours), &self.all_held(repo)?, &[])?;
        let sig = repo.find_commit(self.id)?;
        Self::over(repo, self.main, self.base, &tree, &sig.author(), side)
    }

    /// The conflicts that its files show, at most one for each file.
    pub fn held(self, repo: &Repository) -> Result<Vec<Held>> {
        let mut held = self.all_held(repo)?;
        held.retain(|held| !held.is_settled);
        Ok(held)
    }

    /// Those and the ones that an undo can bring back.
    pub fn all_held(self, repo: &Repository) -> Result<Vec<Held>> {
        let held = self.side.map(|side| held::read(repo, side));
        Ok(held.transpose()?.unwrap_or_default())
    }

    /// The same with these conflicts instead.
    fn holding(self, repo: &Repository, held: &[Held]) -> Result<Self> {
        self.beside(repo, held, &self.waiting(repo)?)
    }

    /// Our sides of settled conflicts that wait for a commit, that of the latest first.
    pub(super) fn waiting(self, repo: &Repository) -> Result<Vec<Waiting>> {
        let waiting = self.side.map(|side| held::read_waiting(repo, side));
        Ok(waiting.transpose()?.unwrap_or_default())
    }

    /// Those that still wait on `main`, once the files are those with these `ids`.
    pub(super) fn waiting_on(
        self,
        repo: &Repository,
        main: Oid,
        ids: &FileIds,
    ) -> Result<Vec<Waiting>> {
        let had = self.file_ids(repo)?;
        let mut waiting = Vec::new();
        for side in self.waiting(repo)? {
            if main == self.main || !is_in(repo, main, side.commit)? {
                waiting.push(side.renamed(&had, ids));
            }
        }
        Ok(waiting)
    }

    /// The same with these sides waiting too, that of the latest conflict first.
    pub fn with_waiting(self, repo: &Repository, mut sides: Vec<Waiting>) -> Result<Self> {
        sides.extend(self.waiting(repo)?);
        self.beside(repo, &self.all_held(repo)?, &sides)
    }

    /// The same files with these conflicts and sides.
    fn beside(self, repo: &Repository, held: &[Held], waiting: &[Waiting]) -> Result<Self> {
        let side = held::write(repo, &self.file_ids(repo)?, held, waiting)?;
        if Some(side) == self.side {
            return Ok(self);
        }
        let open = repo.find_commit(self.id)?;
        let (files, sig) = (open.tree()?, open.author());
        Self::over(repo, self.main, self.base, &files, &sig, side)
    }

    /// The same with this conflict too, in place of another in that file.
    pub fn with_held(self, repo: &Repository, held: Held) -> Result<Self> {
        let mut all = self.all_held(repo)?;
        all.retain(|other| other.path != held.path);
        all.push(held);
        all.sort_by(|a, b| a.path.cmp(&b.path));
        self.holding(repo, &all)
    }

    /// The same without the conflict in the file `path`, whatever that says.
    pub fn without_held(self, repo: &Repository, path: &str) -> Result<Self> {
        self.without_held_in(repo, &[path])
    }

    /// The same for each of these files.
    pub(super) fn without_held_in(self, repo: &Repository, paths: &[&str]) -> Result<Self> {
        let mut held = self.all_held(repo)?;
        held.retain(|held| !paths.contains(&&*held.path));
        self.holding(repo, &held)
    }
}

impl Open {
    /// Moves the open commit onto `main`: what merges comes in, and what clashes
    /// stays as a conflict. On the commit it is on already, this drops what is no
    /// longer a change or a conflict.
    pub fn onto(self, repo: &Repository, main: Oid) -> Result<Self> {
        let (base, ours) = (tree_of(repo, self.base)?, tree_of(repo, self.id)?);
        self.rebuilt(repo, main, &base, &ours, self.file_ids(repo)?)
    }

    /// The same for an open commit with other files, which have `ids`, compared
    /// against `base`.
    pub(super) fn rebuilt(
        self,
        repo: &Repository,
        main: Oid,
        base: &Tree,
        ours: &Tree,
        ids: FileIds,
    ) -> Result<Self> {
        let main_commit = repo.find_commit(main)?;
        let main_tree = main_commit.tree()?;
        let held = held::renamed(self.all_held(repo)?, &self.file_ids(repo)?, &ids);
        // Usual while people type, and there is nothing to merge then.
        let is_on_main = base.id() == main_tree.id();
        let (base, ours, held, ids) = if is_on_main {
            let ids = ids.matched(&files_in(repo, base)?, &files_in(repo, ours)?);
            (base.clone(), ours.clone(), held, ids)
        } else {
            let (base, ours, now) = Self::merged(repo, &main_tree, base, ours, &ids)?;
            let held = held::named_alike(held::renamed(held, &ids, &now), &main_tree);
            (base, ours, held, now)
        };
        let held = held::updated(repo, held, &ours);
        let waiting = self.waiting_on(repo, main, &ids)?;
        let is_same = main == self.main
            && Some(held::write(repo, &ids, &held, &waiting)?) == self.side
            && base.id() == tree_of(repo, self.base)?.id()
            && ours.id() == tree_of(repo, self.id)?.id();
        match is_same {
            true => Ok(self),
            false => Self::on(repo, &main_commit, &base, &ours, ids, &held, &waiting),
        }
    }

    /// `base` and `ours` moved onto main's files, and which of them is which.
    fn merged<'r>(
        repo: &'r Repository,
        main_tree: &Tree<'r>,
        base: &Tree,
        ours: &Tree,
        ids: &FileIds,
    ) -> Result<(Tree<'r>, Tree<'r>, FileIds)> {
        let main_files = files_in(repo, main_tree)?;
        let (base, ours) = (files_in(repo, base)?, files_in(repo, ours)?);
        let moved = move_onto(repo, &base, &main_files, &ours, ids)?;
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
        Ok((write(&moved.base)?, write(&moved.ours)?, moved.ids))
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

/// Removes the refs of open commits other than those of `sessions`, given as
/// `(session, open commit)`, which a server that died left. Returns how many
/// there were. Also forgets what those sessions sent that is of no more use.
pub fn remove_unused(repo: &Repository, sessions: &[(Uuid, Oid)]) -> Result<usize> {
    let used: Vec<String> = sessions
        .iter()
        .map(|(s, open)| kept_ref(*s, *open))
        .collect();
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
    for (session, open) in sessions {
        forget_sent(repo, *session, Open::read(repo, *open)?.main)?;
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
    Open::on(
        repo,
        &main,
        &base.tree()?,
        &newest.tree()?,
        FileIds::default(),
        &[],
        &[],
    )
}
