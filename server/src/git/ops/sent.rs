//! What a session sent to the default branch. Whether a commit is in is for the
//! branch's history to say, not for the answer to the push, which can get lost:
//! a session that follows the branch finds its own commits there. What they
//! took from it is then no change of its own any more, whatever was typed since.
//!
//! Each has a ref from before it is pushed: `refs/editor/sent/<session>/<commit>`.
//! Never pushed. The server drops those of no more use as it starts, when no
//! commit is waiting that was asked for before they got in. It names a commit with
//! the session's base and the files that were sent, as the session had them,
//! whose parents are that base and the commit sent. Its message ends with what
//! someone else had renamed of them on the branch, as JSON.

use std::cmp::Reverse;
use std::collections::BTreeSet;

use anyhow::{Context, Result};
use git2::{Oid, Repository, Tree};
use uuid::Uuid;

use super::{
    Document, Documents, Entry, Open, changed_files, delete_ref, editor_signature, entry_at,
    file_at, folders_of, name_after, set_ref, then, tree_of, with_entries,
};

const SENT: &str = "refs/editor/sent/";
const SUMMARY: &str = "Sent files\n\n";

struct Sent {
    commit: Oid,
    files: Vec<(String, Option<Entry>)>,
    /// Those that someone else had renamed on the branch by then, with their names there.
    moved: Vec<(String, String)>,
}

/// Notes that `commit` is about to be pushed with the changed files `paths` of
/// `open`, or all, some of which are `renamed` in it.
pub fn keep_sent(
    repo: &Repository,
    session: Uuid,
    open: Open,
    paths: Option<&[String]>,
    renamed: &Documents,
    commit: Oid,
) -> Result<()> {
    let ours = tree_of(repo, open.id)?;
    let changed = changed_files(repo, open.base, open.id)?.into_iter();
    let files: Vec<_> = changed
        .map(|file| file.path)
        .filter(|path| paths.is_none_or(|paths| paths.contains(path)))
        .map(|path| (path.clone(), file_at(&ours, &path)))
        .collect();
    let moved = files.iter().filter_map(|(path, _)| {
        let to = name_after(renamed, path).filter(|to| to != path)?;
        Some((path.clone(), to))
    });
    let moved: Vec<(String, String)> = moved.collect();
    let message = format!("{SUMMARY}{}", serde_json::to_string(&moved)?);
    let tree = with_entries(repo, tree_of(repo, open.base)?, &files)?;
    let sig = editor_signature()?;
    let parents = [&repo.find_commit(open.base)?, &repo.find_commit(commit)?];
    let sent = repo.commit(None, &sig, &sig, &message, &tree, &parents)?;
    set_ref(repo, &format!("{SENT}{session}/{commit}"), sent, "push")
}

/// Forgets a commit that the remote refused.
pub fn drop_sent(repo: &Repository, session: Uuid, commit: Oid) -> Result<()> {
    delete_ref(repo, &format!("{SENT}{session}/{commit}"))
}

/// The refs of what the session sent, with the commits they name.
fn all_sent(repo: &Repository, session: Uuid) -> Result<Vec<(String, git2::Commit<'_>)>> {
    let mut all = Vec::new();
    for reference in repo.references_glob(&format!("{SENT}{session}/*"))? {
        let reference = reference?;
        let name = String::from_utf8_lossy(reference.name_bytes()).into_owned();
        all.push((name, reference.peel_to_commit()?));
    }
    Ok(all)
}

/// What the session sent that is in `main` but not in `before`, oldest first.
fn landed(repo: &Repository, session: Uuid, before: Oid, main: Oid) -> Result<Vec<Sent>> {
    let has = |head: Oid, commit: Oid| -> Result<bool> {
        Ok(head == commit || repo.graph_descendant_of(head, commit)?)
    };
    let mut landed = Vec::new();
    for (_, sent) in all_sent(repo, session)? {
        let (base, commit) = (sent.parent_id(0)?, sent.parent_id(1)?);
        if !has(main, commit)? || has(before, commit)? {
            continue;
        }
        let tree = sent.tree()?;
        let files = changed_files(repo, base, sent.id())?.into_iter();
        let files = files.map(|file| (file.path.clone(), file_at(&tree, &file.path)));
        let files = files.collect();
        let message = sent.message()?;
        let moved = message.strip_prefix(SUMMARY).context("not a sent commit")?;
        let moved = serde_json::from_str(moved)?;
        let (since, _) = repo.graph_ahead_behind(main, commit)?;
        landed.push((
            Reverse(since),
            Sent {
                commit,
                files,
                moved,
            },
        ));
    }
    landed.sort_by_key(|(since, _)| *since);
    Ok(landed.into_iter().map(|(_, sent)| sent).collect())
}

/// Forgets what the session sent that is in `main`, which it is on, or can't get
/// in any more: a push that nobody heard back from can only move the branch from
/// the commit it was made on.
pub(super) fn forget_sent(repo: &Repository, session: Uuid, main: Oid) -> Result<()> {
    for (name, sent) in all_sent(repo, session)? {
        if repo.graph_descendant_of(main, sent.parent(1)?.parent_id(0)?)? {
            delete_ref(repo, &name)?;
        }
    }
    Ok(())
}

/// Whether the file `from` can be called `path` with nothing else making way.
fn is_free(tree: &Tree, path: &str, from: &str) -> bool {
    let is_file = |folder: &str| folder != from && file_at(tree, folder).is_some();
    entry_at(tree, path).is_none() && !folders_of(path).any(is_file)
}

fn with_moved<'r>(repo: &'r Repository, tree: Tree<'r>, from: &str, to: &str) -> Result<Tree<'r>> {
    let Some(file) = file_at(&tree, from) else {
        return Ok(tree);
    };
    with_entries(
        repo,
        tree,
        &[(from.to_owned(), None), (to.to_owned(), Some(file))],
    )
}

impl Open {
    /// Moves the session's open commit onto `main`, the default branch as it is
    /// now, like `onto`. Also answers with the last commit of the session's own
    /// that came in by that.
    pub fn follow(
        self,
        repo: &Repository,
        session: Uuid,
        main: Oid,
        documents: &BTreeSet<String>,
    ) -> Result<(Self, Documents, Option<Oid>)> {
        let landed = landed(repo, session, self.main, main)?;
        let (mut base, mut ours) = (tree_of(repo, self.base)?, tree_of(repo, self.id)?);
        let mut renamed = Documents::new();
        for sent in &landed {
            base = with_entries(repo, base, &sent.files)?;
            for (from, to) in &sent.moved {
                let is_here = file_at(&ours, from).is_some();
                // Something else has the name by now: that is for the merge to settle.
                if is_here && !is_free(&ours, to, from) {
                    continue;
                }
                base = with_moved(repo, base, from, to)?;
                if is_here {
                    ours = with_moved(repo, ours, from, to)?;
                    let step = Documents::from([(from.clone(), Document::MovedTo(to.clone()))]);
                    renamed = then(renamed, step);
                }
            }
        }
        let name_now = |path: &String| name_after(&renamed, path);
        let documents = documents.iter().filter_map(name_now).collect();
        let (open, step) = self.rebuilt(repo, main, &base, &ours, &documents)?;
        let commit = landed.last().map(|sent| sent.commit);
        Ok((open, then(renamed, step), commit))
    }
}
