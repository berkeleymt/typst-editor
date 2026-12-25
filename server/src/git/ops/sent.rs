//! What a session sent to the default branch. Whether a commit is in is for the
//! branch's history to say, not for the answer to the push, which can get lost:
//! a session that follows the branch finds its own commits there. What they
//! took from it is then no change of its own any more, whatever was typed since.
//!
//! Each has a ref from before it is pushed until it is in or can't get in:
//! `refs/editor/sent/<session>/<commit>`. Never pushed. It names a commit with
//! the session's base and the files that were sent, as the session had them,
//! whose parents are that base and the commit sent.

use std::cmp::Reverse;
use std::collections::BTreeSet;

use anyhow::Result;
use git2::{Oid, Repository};
use uuid::Uuid;

use super::{
    Documents, Entry, Open, changed_files, delete_ref, editor_signature, file_at, set_ref, tree_of,
    with_entries,
};

const SENT: &str = "refs/editor/sent/";

struct Sent {
    commit: Oid,
    files: Vec<(String, Option<Entry>)>,
}

/// Notes that `commit` is about to be pushed with the changed files `paths` of
/// `open`, or all.
pub fn keep_sent(
    repo: &Repository,
    session: Uuid,
    open: Open,
    paths: Option<&[String]>,
    commit: Oid,
) -> Result<()> {
    let ours = tree_of(repo, open.id)?;
    let changed = changed_files(repo, open.base, open.id)?.into_iter();
    let files: Vec<_> = changed
        .map(|file| file.path)
        .filter(|path| paths.is_none_or(|paths| paths.contains(path)))
        .map(|path| (path.clone(), file_at(&ours, &path)))
        .collect();
    let tree = with_entries(repo, tree_of(repo, open.base)?, &files)?;
    let sig = editor_signature()?;
    let parents = [&repo.find_commit(open.base)?, &repo.find_commit(commit)?];
    let sent = repo.commit(None, &sig, &sig, "Sent files", &tree, &parents)?;
    set_ref(repo, &format!("{SENT}{session}/{commit}"), sent, "push")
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
        let (since, _) = repo.graph_ahead_behind(main, commit)?;
        landed.push((Reverse(since), Sent { commit, files }));
    }
    landed.sort_by_key(|(since, _)| *since);
    Ok(landed.into_iter().map(|(_, sent)| sent).collect())
}

/// Forgets what the session sent, once it is on `main`, except what may still
/// get in: a push that nobody heard back from can only move the branch from the
/// commit it was made on.
pub fn forget_sent(repo: &Repository, session: Uuid, main: Oid) -> Result<()> {
    for (name, sent) in all_sent(repo, session)? {
        if sent.parent(1)?.parent_id(0)? != main {
            delete_ref(repo, &name)?;
        }
    }
    Ok(())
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
        let mut base = tree_of(repo, self.base)?;
        for sent in &landed {
            base = with_entries(repo, base, &sent.files)?;
        }
        let ours = tree_of(repo, self.id)?;
        let (open, renamed) = self.rebuilt(repo, main, &base, &ours, documents)?;
        Ok((open, renamed, landed.last().map(|sent| sent.commit)))
    }
}
