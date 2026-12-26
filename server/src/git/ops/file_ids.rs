//! Which file is which in an open commit. Every file of the base or of the open
//! commit has an id, and by that the names it has in both: a file with two
//! different ones was renamed, one without a name in the base was added, and
//! one without a name in the open commit was deleted.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{is_inside, likeness::Files};

/// What a file is called. It has at least one of the two.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Names {
    /// In the base.
    pub base: Option<String>,
    /// In the open commit.
    pub path: Option<String>,
}

impl Names {
    /// Where the file was and is, if those are different names.
    pub fn renamed(&self) -> Option<(&str, &str)> {
        let (base, path) = (self.base.as_deref()?, self.path.as_deref()?);
        (base != path).then_some((base, path))
    }

    pub fn all(&self) -> impl Iterator<Item = &str> {
        [&self.base, &self.path].into_iter().flatten().map(|s| &**s)
    }
}

/// The files by id. No two have the same name on one side.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileIds(BTreeMap<Uuid, Names>);

#[derive(Serialize, Deserialize)]
struct Line {
    id: Uuid,
    #[serde(flatten)]
    names: Names,
}

impl FileIds {
    /// Reads what `to_text` wrote.
    pub(super) fn from_text(text: &str) -> Result<Self> {
        let lines = text.lines().map(serde_json::from_str::<Line>);
        let files = lines.map(|line| line.map(|line| (line.id, line.names)));
        Ok(Self(
            files.collect::<Result<_, _>>().context("a file's id")?,
        ))
    }

    pub(super) fn to_text(&self) -> Result<String> {
        let mut text = String::new();
        for (id, names) in &self.0 {
            let line = Line {
                id: *id,
                names: names.clone(),
            };
            text.push_str(&serde_json::to_string(&line)?);
            text.push('\n');
        }
        Ok(text)
    }

    pub fn iter(&self) -> impl Iterator<Item = (Uuid, &Names)> {
        self.0.iter().map(|(id, names)| (*id, names))
    }

    pub fn names(&self, id: Uuid) -> Option<&Names> {
        self.0.get(&id)
    }

    /// What the file is called now; `None` if it is gone.
    pub fn path(&self, id: Uuid) -> Option<&str> {
        self.names(id)?.path.as_deref()
    }

    /// The file that is at `path` now.
    pub fn at(&self, path: &str) -> Option<Uuid> {
        let mut files = self.iter();
        let found = files.find(|(_, names)| names.path.as_deref() == Some(path));
        found.map(|(id, _)| id)
    }

    /// The file that is at `path` in the base.
    pub fn from(&self, path: &str) -> Option<Uuid> {
        let mut files = self.iter();
        let found = files.find(|(_, names)| names.base.as_deref() == Some(path));
        found.map(|(id, _)| id)
    }

    /// The file that people mean by `path`: the one there now, or else the one
    /// that was.
    pub fn find(&self, path: &str) -> Option<Uuid> {
        self.at(path).or_else(|| self.from(path))
    }

    /// Gives the file these names, which no other file has from then on.
    pub(super) fn set(&mut self, id: Uuid, names: Names) {
        for other in self.0.values_mut() {
            other.base.take_if(|base| names.base.as_ref() == Some(base));
            other.path.take_if(|path| names.path.as_ref() == Some(path));
        }
        self.0.insert(id, names);
    }

    pub(super) fn set_base(&mut self, id: Uuid, base: Option<String>) {
        let path = self.path(id).map(str::to_owned);
        self.set(id, Names { base, path });
    }

    pub(super) fn set_path(&mut self, id: Uuid, path: Option<String>) {
        let base = self.names(id).and_then(|names| names.base.clone());
        self.set(id, Names { base, path });
    }

    /// Moves the file `from`, or every one in that folder.
    pub(super) fn rename(&mut self, from: &str, to: &str) {
        let moved: Vec<_> = self
            .iter()
            .filter_map(|(id, names)| {
                let path = names.path.as_deref()?;
                let is_moved = path == from || is_inside(path, from);
                is_moved.then(|| (id, format!("{to}{}", &path[from.len()..])))
            })
            .collect();
        for (id, path) in moved {
            self.set_path(id, Some(path));
        }
    }

    /// The same for a base with the files `base` and an open commit with `ours`.
    /// A name that nothing has is given up, and a file without a name gets one. A
    /// new file is the one that was deleted there, if one was, and else has a new id.
    pub(super) fn matched(mut self, base: &Files, ours: &Files) -> Self {
        self.0.retain(|_, names| {
            names.base.take_if(|path| !base.contains_key(path));
            names.path.take_if(|path| !ours.contains_key(path));
            *names != Names::default()
        });
        let by = |name: fn(&Names) -> &Option<String>, files: &Self| -> BTreeMap<String, Uuid> {
            let named = files.iter();
            named
                .filter_map(|(id, names)| Some((name(names).clone()?, id)))
                .collect()
        };
        let (from, at) = (
            by(|names| &names.base, &self),
            by(|names| &names.path, &self),
        );
        for path in ours.keys().filter(|path| !at.contains_key(*path)) {
            let deleted = from.get(path).filter(|id| self.path(**id).is_none());
            let id = deleted.copied().unwrap_or_else(Uuid::new_v4);
            self.0.entry(id).or_default().path = Some(path.clone());
        }
        let at = by(|names| &names.path, &self);
        for path in base.keys().filter(|path| !from.contains_key(*path)) {
            let added = at.get(path).filter(|id| self.0[id].base.is_none());
            let id = added.copied().unwrap_or_else(Uuid::new_v4);
            self.0.entry(id).or_default().base = Some(path.clone());
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use git2::Oid;

    use super::*;

    fn files(paths: &[&str]) -> Files {
        let entry = (Oid::ZERO_SHA1, 0o100644);
        paths.iter().map(|path| (path.to_string(), entry)).collect()
    }

    #[test]
    fn a_file_keeps_its_id_through_renames_and_when_it_comes_back() {
        let base = files(&["a", "b", "x/1", "x/2"]);
        let start = FileIds::default().matched(&base, &base);
        let [a, b, one] = ["a", "b", "x/1"].map(|path| start.at(path).unwrap());

        // Two files swap names.
        let mut ids = start.clone();
        ids.rename("a", "t");
        ids.rename("b", "a");
        ids.rename("t", "b");
        let ids = ids.matched(&base, &base);
        assert_eq!((ids.at("a"), ids.at("b")), (Some(b), Some(a)));
        assert_eq!((ids.from("a"), ids.from("b")), (Some(a), Some(b)));
        assert_eq!(FileIds::from_text(&ids.to_text().unwrap()).unwrap(), ids);

        let mut ids = start.clone();
        ids.rename("x", "y");
        assert_eq!(ids.path(one), Some("y/1"));

        let gone = start.clone().matched(&base, &files(&["b"]));
        assert_eq!((gone.path(a), gone.from("a")), (None, Some(a)));
        assert_eq!(gone.matched(&base, &base), start);

        // Where a file was moved away, another is a new one.
        let mut ids = start.clone();
        ids.rename("a", "c");
        let ids = ids.matched(&base, &files(&["a", "c", "b", "x/1", "x/2"]));
        let new = ids.at("a").unwrap();
        assert!(new != a && ids.names(new).unwrap().base.is_none());
        assert_eq!(ids.path(a), Some("c"));
    }
}
