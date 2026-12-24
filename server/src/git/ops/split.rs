//! Committing: the chosen changes become a commit on the default branch, and
//! the rest stays open on top of it.

use std::collections::BTreeSet;

use anyhow::Result;
use git2::{Oid, Repository, Tree};
use uuid::Uuid;

use super::{
    Author, Documents, Entry, Open, Settled, Trees, changed_files, editor_signature, file_at,
    is_inside,
    settled::{joined, settled_with},
    signature, with_entries, with_trailers,
};

/// Changes chosen out of an open commit. There is none with a conflict in it,
/// so a conflict can't be committed.
pub struct Split<'r> {
    open: Open,
    trees: Trees<'r>,
    /// The chosen files with what they are now; no entry for a deleted one.
    chosen: Vec<(String, Option<Entry>)>,
    /// The names of what stays uncommitted.
    left: Vec<String>,
}

impl<'r> Split<'r> {
    /// Chooses the changed files `paths`, or all. Answers with the paths of
    /// the conflicts among them, if there are any.
    pub fn new(
        repo: &'r Repository,
        open: Open,
        paths: Option<&[String]>,
    ) -> Result<std::result::Result<Self, Vec<String>>> {
        let trees = Trees::read(repo, open)?;
        let touches = |path: &str| {
            let is_same = |p: &String| p == path || is_inside(p, path) || is_inside(path, p);
            paths.is_none_or(|paths| paths.iter().any(is_same))
        };
        let (in_the_way, others): (Vec<_>, Vec<_>) = trees
            .clashes(repo)?
            .into_iter()
            .partition(|clash| clash.paths().any(touches));
        let reverts = open.reverts(repo)?.into_iter().map(|revert| revert.path);
        let (reverts_in_the_way, reverts): (Vec<_>, Vec<_>) = reverts.partition(|p| touches(p));
        if !in_the_way.is_empty() || !reverts_in_the_way.is_empty() {
            let paths = in_the_way.iter().map(|clash| clash.path().to_owned());
            let paths: BTreeSet<String> = paths.chain(reverts_in_the_way).collect();
            return Ok(Err(paths.into_iter().collect()));
        }
        let changed = changed_files(repo, open.base, open.id)?.into_iter();
        let (chosen, left): (Vec<_>, Vec<_>) = changed
            .map(|file| file.path)
            .partition(|path| paths.is_none_or(|paths| paths.contains(path)));
        let clashing = others.iter().flat_map(|clash| clash.paths());
        Ok(Ok(Self {
            open,
            left: left
                .into_iter()
                .chain(clashing.map(str::to_owned))
                .chain(reverts)
                .collect(),
            chosen: chosen
                .into_iter()
                .map(|path| (path.clone(), file_at(&trees.ours, &path)))
                .collect(),
            trees,
        }))
    }

    /// The default branch's files with the chosen changes.
    fn files(&self, repo: &'r Repository) -> Result<Tree<'r>> {
        // Where nothing clashes, the base has what main has.
        with_entries(repo, self.trees.main.clone(), &self.chosen)
    }

    /// They as a commit that is on no branch and says nothing.
    pub fn unpublished(&self, repo: &'r Repository) -> Result<Oid> {
        let sig = editor_signature()?;
        let main = repo.find_commit(self.open.main)?;
        let files = self.files(repo)?;
        Ok(repo.commit(None, &sig, &sig, "Chosen files", &files, &[&main])?)
    }

    /// Our sides of settled conflicts that the commit takes along.
    pub fn settled(&self, repo: &'r Repository, session: Uuid) -> Result<Vec<Settled>> {
        settled_with(repo, session, self.open, &self.left, &self.files(repo)?)
    }

    /// Makes the commit, for `push` to move the branch to. `None` if the
    /// default branch has all of it already.
    pub fn commit(
        &self,
        repo: &'r Repository,
        session: Uuid,
        author: &Author,
        message: &str,
    ) -> Result<Option<Oid>> {
        let files = self.files(repo)?;
        if files.id() == self.trees.main.id() {
            return Ok(None);
        }
        let settled = self.settled(repo, session)?;
        let summary = message.lines().next().unwrap_or_default();
        let mut parents = vec![repo.find_commit(self.open.main)?];
        if let Some(sides) = joined(repo, &settled, summary)? {
            parents.push(repo.find_commit(sides)?);
        }
        let trailers: Vec<String> = settled.iter().flat_map(Settled::trailers).collect();
        let commit = repo.commit(
            None,
            &signature(author)?,
            &editor_signature()?,
            &with_trailers(message, &trailers),
            &files,
            &parents.iter().collect::<Vec<_>>(),
        )?;
        Ok(Some(commit))
    }

    /// The open commit with what wasn't chosen, on the commit `committed` that
    /// has the rest.
    pub fn rest(
        &self,
        repo: &'r Repository,
        committed: Oid,
        documents: &BTreeSet<String>,
    ) -> Result<(Open, Documents)> {
        let base = with_entries(repo, self.trees.base.clone(), &self.chosen)?;
        self.open
            .rebuilt(repo, committed, &base, &self.trees.ours, documents)
    }
}
