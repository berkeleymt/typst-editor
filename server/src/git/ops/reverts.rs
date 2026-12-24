//! Reverts that clash with later edits. What of the commit's change could be
//! taken back is in the session's file already; the rest waits to be settled, as
//! a conflict between that file and the one from before the commit.
//!
//! They are kept in a commit that is the open commit's second parent. That one
//! only depends on what it holds, so the same reverts are the same commit.

use anyhow::{Context, Result, ensure};
use git2::{Oid, Repository, Signature, Time, Tree};

use super::{
    Documents, Entry, editor_signature, file_at, name_after,
    onto::merge_lines,
    replaced::{quoted, unquoted},
    with_entries,
};

const REVERTS: &str = "Unsettled reverts";

/// What is left of reverting a commit's change to one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revert {
    /// What the session calls the file, or did before it was deleted.
    pub path: String,
    pub commit: Oid,
    /// The file after the commit, less what is taken back already.
    pub base: Option<Entry>,
    /// The file before the commit; `None` if that added it.
    pub before: Option<Entry>,
}

/// The reverts kept in `commit`.
pub(super) fn read(repo: &Repository, commit: Option<Oid>) -> Result<Vec<Revert>> {
    let Some(commit) = commit else {
        return Ok(Vec::new());
    };
    let commit = repo.find_commit(commit)?;
    ensure!(
        commit.summary()? == Some(REVERTS),
        "{} holds no reverts",
        commit.id()
    );
    let tree = commit.tree()?;
    let listed = commit.message()?.lines().skip(2).enumerate();
    listed
        .map(|(i, line)| {
            let (commit, path) = line.split_once(' ').context("a revert without a file")?;
            Ok(Revert {
                path: unquoted(path),
                commit: Oid::from_str(commit)?,
                base: file_at(&tree, &format!("{i}/base")),
                before: file_at(&tree, &format!("{i}/before")),
            })
        })
        .collect()
}

/// Keeps `reverts` in a commit; `None` if there are none.
pub(super) fn write(repo: &Repository, reverts: &[Revert]) -> Result<Option<Oid>> {
    if reverts.is_empty() {
        return Ok(None);
    }
    let mut message = format!("{REVERTS}\n\n");
    let mut files = Vec::new();
    for (i, revert) in reverts.iter().enumerate() {
        message.push_str(&format!("{} {}\n", revert.commit, quoted(&revert.path)));
        files.push((format!("{i}/base"), revert.base));
        files.push((format!("{i}/before"), revert.before));
    }
    let empty = repo.find_tree(repo.treebuilder(None)?.write()?)?;
    let tree = with_entries(repo, empty, &files)?;
    let editor = editor_signature()?;
    let sig = Signature::new(editor.name()?, editor.email()?, &Time::new(0, 0))?;
    Ok(Some(repo.commit(None, &sig, &sig, &message, &tree, &[])?))
}

/// `reverts` once files have other names. One whose file is gone goes too.
pub(super) fn renamed(reverts: Vec<Revert>, names: &Documents) -> Vec<Revert> {
    let reverts = reverts.into_iter();
    reverts
        .filter_map(|revert| {
            let path = name_after(names, &revert.path)?;
            Some(Revert { path, ..revert })
        })
        .collect()
}

/// Takes back in `ours` what doesn't clash with it any more, and leaves out the
/// reverts that are done with that.
pub(super) fn settle<'r>(
    repo: &'r Repository,
    reverts: Vec<Revert>,
    mut ours: Tree<'r>,
) -> Result<(Vec<Revert>, Tree<'r>)> {
    let mut left = Vec::new();
    for mut revert in reverts {
        let now = file_at(&ours, &revert.path);
        let after = if now == revert.base {
            revert.base = revert.before;
            revert.before
        } else {
            match merged(repo, revert.base, revert.before, now)? {
                Some((base, now)) => {
                    revert.base = Some(base);
                    Some(now)
                }
                None => now,
            }
        };
        if after != now {
            ours = with_entries(repo, ours, &[(revert.path.clone(), after)])?;
        }
        if after != revert.before && revert.base != revert.before {
            left.push(revert);
        }
    }
    Ok((left, ours))
}

/// Merges what a revert does, from `base` to `before`, into the file as it is
/// `now`. Answers with what `base` is after that, which differs from `before`
/// where they clash, and the file. `None` if one of them isn't text.
pub(super) fn merged(
    repo: &Repository,
    base: Option<Entry>,
    before: Option<Entry>,
    now: Option<Entry>,
) -> Result<Option<(Entry, Entry)>> {
    let (Some(base), Some(before), Some(now)) = (base, before, now) else {
        return Ok(None);
    };
    let texts = [base, before, now].map(|entry| text(repo, entry));
    let [Some(base_text), Some(before_text), Some(now_text)] = texts else {
        return Ok(None);
    };
    let (new_base, new_now) = merge_lines(
        base_text.as_bytes(),
        before_text.as_bytes(),
        now_text.as_bytes(),
    )?;
    let mode = if now.1 == base.1 { before.1 } else { now.1 };
    Ok(Some((
        (repo.blob(&new_base)?, before.1),
        (repo.blob(&new_now)?, mode),
    )))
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
