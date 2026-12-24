//! Conflicts that the session's files show. The versions that clash are kept in
//! a commit that is the open commit's second parent; the markers in a file's
//! text only show them, so one that someone breaks doesn't end the conflict.
//!
//! That commit only depends on what it holds, so the same conflicts are the
//! same commit.

use anyhow::{Context, Result, ensure};
use git2::{Oid, Repository, Signature, Time, Tree};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    Documents, Entry, Open, editor_signature, file_at, is_folder,
    markers::{first_leftover, has_marker, mine_only, with_conflicts, with_mains},
    name_after, tree_of, with_entries,
};

const HELD: &str = "Conflicts";

/// A conflict in one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    /// What the session calls the file, or did before it was deleted.
    pub path: String,
    /// What `theirs` is, for people.
    pub name: String,
    /// Whether it is main's version.
    pub is_main: bool,
    /// What `theirs` calls the file, if that clashes too.
    pub theirs_path: Option<String>,
    /// The version that both sides changed. No entry in any of them: no file.
    pub base: Option<Entry>,
    /// The session's, from before the conflict was put into the file.
    pub mine: Option<Entry>,
    pub theirs: Option<Entry>,
    /// Its markers were taken out. It is kept for when an undo brings them back.
    pub is_settled: bool,
}

#[derive(Serialize, Deserialize)]
struct Line {
    path: String,
    name: String,
    #[serde(default)]
    is_main: bool,
    theirs_path: Option<String>,
    #[serde(default)]
    is_settled: bool,
}

/// The conflicts kept in `commit`.
pub(super) fn read(repo: &Repository, commit: Option<Oid>) -> Result<Vec<Held>> {
    let Some(commit) = commit else {
        return Ok(Vec::new());
    };
    let commit = repo.find_commit(commit)?;
    ensure!(
        commit.summary()? == Some(HELD),
        "{} holds no conflicts",
        commit.id()
    );
    let tree = commit.tree()?;
    let lines = commit.message()?.lines().skip(2).enumerate();
    lines
        .map(|(i, line)| {
            let line: Line = serde_json::from_str(line).context("a conflict without a file")?;
            let side = |side: &str| file_at(&tree, &format!("{i}/{side}"));
            Ok(Held {
                path: line.path,
                name: line.name,
                is_main: line.is_main,
                theirs_path: line.theirs_path,
                base: side("base"),
                mine: side("mine"),
                theirs: side("theirs"),
                is_settled: line.is_settled,
            })
        })
        .collect()
}

/// Keeps `held` in a commit; `None` if there are none.
pub(super) fn write(repo: &Repository, held: &[Held]) -> Result<Option<Oid>> {
    if held.is_empty() {
        return Ok(None);
    }
    let mut message = format!("{HELD}\n\n");
    let mut files = Vec::new();
    for (i, held) in held.iter().enumerate() {
        let line = Line {
            path: held.path.clone(),
            name: held.name.clone(),
            is_main: held.is_main,
            theirs_path: held.theirs_path.clone(),
            is_settled: held.is_settled,
        };
        message.push_str(&serde_json::to_string(&line)?);
        message.push('\n');
        for (side, entry) in [
            ("base", held.base),
            ("mine", held.mine),
            ("theirs", held.theirs),
        ] {
            files.push((format!("{i}/{side}"), entry));
        }
    }
    let empty = repo.find_tree(repo.treebuilder(None)?.write()?)?;
    let tree = with_entries(repo, empty, &files)?;
    let editor = editor_signature()?;
    let sig = Signature::new(editor.name()?, editor.email()?, &Time::new(0, 0))?;
    Ok(Some(repo.commit(None, &sig, &sig, &message, &tree, &[])?))
}

/// `held` once files have other names. One whose file is gone goes too.
pub(super) fn renamed(held: Vec<Held>, names: &Documents) -> Vec<Held> {
    held.into_iter()
        .filter_map(|held| {
            let path = name_after(names, &held.path)?;
            Some(Held { path, ..held })
        })
        .collect()
}

/// `held` without the names that main, whose files are these, no longer has for
/// them, as it calls them what the session does.
pub(super) fn named_alike(held: Vec<Held>, main: &Tree) -> Vec<Held> {
    let is_alike = |held: &Held| {
        let theirs = held.theirs_path.as_ref().filter(|_| held.is_main);
        theirs.is_some_and(|theirs| {
            file_at(main, theirs).is_none() && file_at(main, &held.path).is_some()
        })
    };
    held.into_iter()
        .filter_map(|held| match is_alike(&held) {
            true if held.is_about_name() => None,
            true => Some(Held {
                theirs_path: None,
                ..held
            }),
            false => Some(held),
        })
        .collect()
}

impl Held {
    /// All three versions, if each is a text, which markers can show. Of a file
    /// that both sides added everything clashes. An SVG is only shown as an image.
    pub(super) fn texts(&self, repo: &Repository) -> Option<[String; 3]> {
        if self.path.to_ascii_lowercase().ends_with(".svg") {
            return None;
        }
        let (mine, theirs) = (text(repo, self.mine?)?, text(repo, self.theirs?)?);
        let base = self
            .base
            .map_or(Some(String::new()), |base| text(repo, base))?;
        Some([base, mine, theirs])
    }

    /// Whether the two versions only have another name.
    pub(super) fn is_about_name(&self) -> bool {
        let id = |entry: Option<Entry>| entry.map(|(id, _)| id);
        self.theirs_path.is_some() && id(self.mine) == id(self.theirs)
    }

    /// The file's text with this conflict in it; `None` if markers can't show it.
    pub fn marked(&self, repo: &Repository) -> Result<Option<String>> {
        let Some([base, mine, theirs]) = self.texts(repo) else {
            return Ok(None);
        };
        let text = if self.is_main {
            let base = self.base.map(|_| &*base);
            with_mains(base, &mine, &theirs, &self.name)
        } else {
            with_conflicts(&base, &mine, &theirs, &self.name)
        };
        text.map(Some)
    }

    /// What is still to be settled of it in these files, if anything is.
    fn left(&self, repo: &Repository, ours: &Tree) -> Option<Left> {
        let now = file_at(ours, &self.path);
        if self.is_about_name() {
            let is_left = now.is_some() && self.theirs_path.as_ref() != Some(&self.path);
            return is_left.then_some(Left::Name);
        }
        if let Some(versions) = self.texts(repo) {
            let now = text(repo, now?)?;
            let line = first_leftover(&versions, &self.name, &now)?;
            let without = mine_only(&now, false);
            let is_broken = first_leftover(&versions, &self.name, &without).is_some();
            return Some(Left::Markers { line, is_broken });
        }
        let is_settled = now == self.theirs || (now.is_none() && self.mine.is_some());
        (!is_settled).then_some(Left::Choice {
            mine: match now {
                Some(_) => Mine::File,
                None if is_folder(ours, &self.path) => Mine::Folder,
                None => Mine::Deleted,
            },
            theirs_deleted: self.theirs.is_none(),
        })
    }
}

/// `held` as they are with these files. A choice that was made goes, as no undo
/// takes that back.
pub(super) fn updated(repo: &Repository, held: Vec<Held>, ours: &Tree) -> Vec<Held> {
    let update = |held: Held| {
        let now = file_at(ours, &held.path);
        let is_settled = match held.texts(repo).filter(|_| !held.is_about_name()) {
            Some(versions) if held.is_settled => {
                !has_marker(&versions, &held.name, &text(repo, now?)?)
            }
            Some(_) => {
                now?;
                held.left(repo, ours).is_none()
            }
            None => {
                held.left(repo, ours)?;
                false
            }
        };
        Some(Held { is_settled, ..held })
    };
    held.into_iter().filter_map(update).collect()
}

/// What is left to do about a conflict.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Left {
    /// To take the markers out of the text. The first is on `line`, counting from 1.
    /// If it `is_broken`, there are some that aren't of a whole conflict.
    Markers { line: usize, is_broken: bool },
    /// To choose one version of what isn't text, or was deleted.
    Choice { mine: Mine, theirs_deleted: bool },
    /// To choose the name.
    Name,
}

/// What the session has at the name of a file that is in conflict.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum Mine {
    File,
    Folder,
    Deleted,
}

/// A file with a conflict to settle.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct Unsettled {
    pub path: String,
    /// What the version is that clashes with the session's.
    pub name: String,
    pub is_main: bool,
    /// What that calls the file, if the names clash.
    pub theirs_path: Option<String>,
    #[serde(flatten)]
    #[ts(flatten)]
    pub left: Left,
}

/// The session's files with a conflict to settle.
pub fn unsettled_files(repo: &Repository, open: Open) -> Result<Vec<Unsettled>> {
    let ours = tree_of(repo, open.id)?;
    let held = open.held(repo)?.into_iter();
    Ok(held
        .filter_map(|held| {
            let left = held.left(repo, &ours)?;
            Some(Unsettled {
                path: held.path,
                name: held.name,
                is_main: held.is_main,
                theirs_path: held.theirs_path,
                left,
            })
        })
        .collect())
}

/// What a file says, if it is text. What a link says is not to be merged with that.
pub(super) fn text(repo: &Repository, (id, mode): Entry) -> Option<String> {
    if mode == i32::from(git2::FileMode::Link) {
        return None;
    }
    let content = repo.find_blob(id).ok()?.content().to_vec();
    let text = String::from_utf8(content).ok()?;
    (!text.contains('\0')).then_some(text)
}
