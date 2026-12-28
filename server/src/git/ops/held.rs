//! What git has no place for in the open commit itself: which file is which
//! (see `FileIds`), the conflicts that the files show, and our sides of settled
//! ones that wait for a commit (see `settled`). All are kept in a commit that is the open commit's second parent. It has the versions that
//! clash; the markers in a file's text only show them, so one that someone
//! breaks doesn't end the conflict.
//!
//! That commit only depends on what it holds, so typing makes no new one.

use anyhow::{Context, Result, ensure};
use git2::{FileMode, Oid, Repository, Signature, Time, Tree};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    Entry, FileIds, Open, editor_signature, empty_tree, file_at, is_folder,
    markers::{first_leftover, has_marker, is_broken, with_conflicts, with_mains},
    settled::Waiting,
    tree_of, with_entries,
};

/// The summary of each such commit, and of those from before files had ids.
const SIDE: &str = "Files";
const OLD_SIDE: &str = "Conflicts";

/// The blob in it that has the ids.
const IDS: &str = "files";

/// The blob in it that has the sides that wait, if any do.
const WAITING: &str = "settled";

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

/// The ids kept in `commit`; `None` if it is from before files had any.
pub(super) fn read_ids(repo: &Repository, commit: Oid) -> Result<Option<FileIds>> {
    let Some((ids, _)) = file_at(&tree_of(repo, commit)?, IDS) else {
        return Ok(None);
    };
    let ids = repo.find_blob(ids)?;
    FileIds::from_text(std::str::from_utf8(ids.content())?).map(Some)
}

/// The settled sides kept in `commit`, that of the latest conflict first.
pub(super) fn read_waiting(repo: &Repository, commit: Oid) -> Result<Vec<Waiting>> {
    let Some((waiting, _)) = file_at(&tree_of(repo, commit)?, WAITING) else {
        return Ok(Vec::new());
    };
    let waiting = repo.find_blob(waiting)?;
    serde_json::from_slice(waiting.content()).context("the settled sides")
}

/// The conflicts kept in `commit`.
pub(super) fn read(repo: &Repository, commit: Oid) -> Result<Vec<Held>> {
    let commit = repo.find_commit(commit)?;
    ensure!(
        [Some(SIDE), Some(OLD_SIDE)].contains(&commit.summary()?),
        "{} holds no files and conflicts",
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

/// Keeps all of it in a commit.
pub(super) fn write(
    repo: &Repository,
    ids: &FileIds,
    held: &[Held],
    waiting: &[Waiting],
) -> Result<Oid> {
    let mut message = format!("{SIDE}\n\n");
    let ids = repo.blob(ids.to_text()?.as_bytes())?;
    let mut files = vec![(IDS.to_owned(), Some((ids, FileMode::Blob.into())))];
    if !waiting.is_empty() {
        let waiting = repo.blob(&serde_json::to_vec(waiting)?)?;
        files.push((WAITING.to_owned(), Some((waiting, FileMode::Blob.into()))));
    }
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
    let tree = with_entries(repo, empty_tree(repo)?, &files)?;
    let editor = editor_signature()?;
    let sig = Signature::new(editor.name()?, editor.email()?, &Time::new(0, 0))?;
    Ok(repo.commit(None, &sig, &sig, &message, &tree, &[])?)
}

/// `held` once the files `before` are `after`. One whose file is no more goes too.
pub(super) fn renamed(held: Vec<Held>, before: &FileIds, after: &FileIds) -> Vec<Held> {
    held.into_iter()
        .filter_map(|held| {
            let Some(id) = before.at(&held.path) else {
                return Some(held);
            };
            let path = after.names(id)?.path.clone().unwrap_or(held.path);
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
            let is_broken = is_broken(&versions, &self.name, &now);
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
            // A file that is no text any more has no markers left.
            Some(versions) => text(repo, now?)
                .is_none_or(|now| first_leftover(&versions, &held.name, &now).is_none()),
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
