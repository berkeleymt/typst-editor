//! What a session changed, file by file, for choosing what to commit or discard.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use git2::Repository;
use serde::Serialize;
use uuid::Uuid;

use super::{
    ChangeKind, ChangedFile, Entry, FileIds, Open,
    file_ids::Names,
    likeness::{Files, files_in},
    overlaps, tree_of,
};

/// A changed file of the open commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct UncommittedFile {
    /// `null` for a conflict about a file that is neither here nor in the base.
    #[ts(type = "string | null")]
    pub id: Option<Uuid>,
    #[serde(flatten)]
    #[ts(flatten)]
    pub file: ChangedFile,
}

/// The files of an open commit and its base.
pub struct Uncommitted {
    pub ids: FileIds,
    base: Files,
    ours: Files,
}

impl Uncommitted {
    pub fn read(repo: &Repository, open: Open) -> Result<Self> {
        Ok(Self {
            ids: open.file_ids(repo)?,
            base: files_in(repo, &tree_of(repo, open.base)?)?,
            ours: files_in(repo, &tree_of(repo, open.id)?)?,
        })
    }

    fn is_changed(&self, names: &Names) -> bool {
        let was = names.base.as_ref().map(|path| self.base[path]);
        let is = names.path.as_ref().map(|path| self.ours[path]);
        names.base != names.path || was != is
    }

    /// The files that are changed, renamed, added or deleted.
    pub fn changed(&self) -> BTreeSet<Uuid> {
        let changed = self.ids.iter().filter(|(_, names)| self.is_changed(names));
        changed.map(|(id, _)| id).collect()
    }

    /// The same for people, sorted by path. A deleted file isn't in it where
    /// another one has its place now: that one says so.
    pub fn list(&self) -> Vec<UncommittedFile> {
        let changed = self.ids.iter().filter(|(_, names)| self.is_changed(names));
        let mut files: Vec<_> = changed
            .filter_map(|(id, names)| {
                let (path, kind) = match (&names.base, &names.path) {
                    (None, None) => return None,
                    (None, Some(path)) => (path, ChangeKind::Added),
                    (Some(base), None) if self.ours.contains_key(base) => return None,
                    (Some(base), None) => (base, ChangeKind::Deleted),
                    (Some(base), Some(path)) if base == path => (path, ChangeKind::Modified),
                    (Some(from), Some(path)) => (path, ChangeKind::Renamed { from: from.clone() }),
                };
                let path = path.clone();
                let (id, file) = (Some(id), ChangedFile { path, kind });
                Some(UncommittedFile { id, file })
            })
            .collect();
        files.sort_by(|a, b| a.file.path.cmp(&b.file.path));
        files
    }

    /// `chosen`, with the files that have to be committed along with them: those
    /// that were moved away or deleted to make room for one of them.
    pub fn with_needed(&self, chosen: BTreeSet<Uuid>) -> BTreeSet<Uuid> {
        closure(chosen, |id| {
            let path = self.ids.path(id);
            let others = self.ids.iter().filter(move |(_, names)| {
                let base = names.base.as_deref().filter(|_| names.base != names.path);
                base.zip(path)
                    .is_some_and(|(base, path)| overlaps(base, path))
            });
            others.map(|(id, _)| id)
        })
    }

    /// `chosen`, with the files that have to go back along with them, as they
    /// are where one of them was. `Err` with where a new file is in the way.
    pub fn with_displaced(&self, chosen: BTreeSet<Uuid>) -> Result<BTreeSet<Uuid>, String> {
        let all = closure(chosen.clone(), |id| {
            let names = self.ids.names(id).filter(|names| names.base != names.path);
            let base = names.and_then(|names| names.base.as_deref());
            let others = self.ids.iter().filter(move |(_, names)| {
                let path = names.path.as_deref();
                base.zip(path)
                    .is_some_and(|(base, path)| overlaps(base, path))
            });
            others.map(|(id, _)| id)
        });
        for id in all.difference(&chosen) {
            if let Some(Names {
                base: None,
                path: Some(path),
            }) = self.ids.names(*id)
            {
                return Err(path.clone());
            }
        }
        Ok(all)
    }

    /// What `files` change about the base: what is at each name that any of them
    /// has. Nothing is there if there is no entry.
    pub fn entries(&self, files: &BTreeSet<Uuid>) -> Vec<(String, Option<Entry>)> {
        self.sides(files, |names| (&names.base, &names.path), &self.ours)
    }

    /// What undoes that.
    pub fn undone(&self, files: &BTreeSet<Uuid>) -> Vec<(String, Option<Entry>)> {
        self.sides(files, |names| (&names.path, &names.base), &self.base)
    }

    fn sides(
        &self,
        files: &BTreeSet<Uuid>,
        names: impl Fn(&Names) -> (&Option<String>, &Option<String>),
        to: &Files,
    ) -> Vec<(String, Option<Entry>)> {
        let all: Vec<_> = files.iter().filter_map(|id| self.ids.names(*id)).collect();
        let is = all.iter().filter_map(|n| names(n).1.clone());
        let is: BTreeMap<String, Entry> = is.map(|path| (path.clone(), to[&path])).collect();
        let was = all.iter().filter_map(|n| names(n).0.clone());
        // First what goes, as that can be in the way of the rest.
        let gone = was.filter(|path| !is.contains_key(path));
        let mut entries: Vec<_> = gone.map(|path| (path, None)).collect();
        entries.extend(is.into_iter().map(|(path, entry)| (path, Some(entry))));
        entries
    }
}

/// `files` with all that `others` says each of them brings along.
fn closure<I: Iterator<Item = Uuid>>(
    mut files: BTreeSet<Uuid>,
    others: impl Fn(Uuid) -> I,
) -> BTreeSet<Uuid> {
    let mut new: Vec<Uuid> = files.iter().copied().collect();
    while let Some(id) = new.pop() {
        new.extend(others(id).filter(|other| files.insert(*other)));
    }
    files
}
