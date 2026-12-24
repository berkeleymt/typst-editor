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
    Documents, Entry, Open, editor_signature, file_at,
    markers::{first_leftover, has_marker, with_conflicts},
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
            let Line {
                path,
                name,
                is_settled,
            } = serde_json::from_str(line).context("a conflict without a file")?;
            let side = |side: &str| file_at(&tree, &format!("{i}/{side}"));
            Ok(Held {
                path,
                name,
                base: side("base"),
                mine: side("mine"),
                theirs: side("theirs"),
                is_settled,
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

impl Held {
    /// All three versions, if each is a text, which markers can show. An SVG is
    /// only shown as an image.
    fn texts(&self, repo: &Repository) -> Option<[String; 3]> {
        if self.path.to_ascii_lowercase().ends_with(".svg") {
            return None;
        }
        let text = |entry: Option<Entry>| text(repo, entry?);
        Some([text(self.base)?, text(self.mine)?, text(self.theirs)?])
    }

    /// The file's text with this conflict in it; `None` if markers can't show it.
    pub fn marked(&self, repo: &Repository) -> Result<Option<String>> {
        let Some([base, mine, theirs]) = self.texts(repo) else {
            return Ok(None);
        };
        with_conflicts(&base, &mine, &theirs, &self.name).map(Some)
    }

    /// What is still to be settled of it where the file is `now`, if anything is.
    fn left(&self, repo: &Repository, now: Option<Entry>) -> Option<Left> {
        if let Some(versions) = self.texts(repo) {
            let line = first_leftover(&versions, &self.name, &text(repo, now?)?)?;
            return Some(Left::Markers { line });
        }
        let is_settled = now == self.theirs || (now.is_none() && self.mine.is_some());
        (!is_settled).then_some(Left::Choice {
            mine_deleted: now.is_none(),
            theirs_deleted: self.theirs.is_none(),
        })
    }
}

/// `held` as they are with these files. A choice that was made goes, as no undo
/// takes that back.
pub(super) fn updated(repo: &Repository, held: Vec<Held>, ours: &Tree) -> Vec<Held> {
    let update = |held: Held| {
        let now = file_at(ours, &held.path);
        let is_settled = match held.texts(repo) {
            Some(versions) if held.is_settled => {
                !has_marker(&versions, &held.name, &text(repo, now?)?)
            }
            Some(_) => {
                now?;
                held.left(repo, now).is_none()
            }
            None => {
                held.left(repo, now)?;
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
    Markers { line: usize },
    /// To choose one version of what isn't text, or was deleted.
    Choice {
        mine_deleted: bool,
        theirs_deleted: bool,
    },
}

/// A file with a conflict to settle.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct Unsettled {
    pub path: String,
    /// What the version is that clashes with the session's.
    pub name: String,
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
            let left = held.left(repo, file_at(&ours, &held.path))?;
            let Held { path, name, .. } = held;
            Some(Unsettled { path, name, left })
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
