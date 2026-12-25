//! Reading the commits of a branch.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;

use super::held::{self, Held};
use super::settled::Kept;
use super::{
    ChangeKind, ChangedFile, EDITED_BY_TRAILER, Entry, MAIN_PATH_TRAILER, OURS_PATH_TRAILER,
    OURS_TRAILER, Open, Replaced, SETTLED_TRAILER, are_trailers, entry_at, file_at, file_entry,
    goes_on, is_inside, list_files, tree_of, unquoted,
};
use crate::git::parts;

/// How far back to look for who changed the default branch since a settled
/// conflict's other side started.
const FORK_SEARCH: usize = 2000;

/// Where a file is as one side had it, before settling.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct KeptSide {
    pub commit: String,
    pub path: String,
}

/// A conflict settled by a commit. Either original can be read at its commit
/// and restored from it.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ResolvedConflict {
    /// The files it settled.
    pub paths: Vec<String>,
    /// The session's side of each of these files.
    pub ours: BTreeMap<String, KeptSide>,
    /// The default branch's side of each of them.
    pub theirs: BTreeMap<String, KeptSide>,
    /// Who edited those files in the session.
    pub ours_by: Vec<String>,
    /// Who committed the default branch's side: the authors of its commits to
    /// those files since the session's side started.
    pub theirs_by: Vec<String>,
}

/// What the trailers of a commit say about one file it settled.
struct SettledFile {
    path: String,
    main_path: Option<String>,
    ours_path: Option<String>,
    ours: Vec<Oid>,
    edited_by: Vec<String>,
}

/// Each file's trailers start with its path. Of two of a kind, the later
/// counts.
fn settled_files(message: &str) -> Vec<SettledFile> {
    let lines: Vec<&str> = message.lines().collect();
    lines
        .chunk_by(|_, next| !next.starts_with(SETTLED_TRAILER))
        .filter_map(|trailers| {
            let all = |key| {
                trailers
                    .iter()
                    .filter_map(move |line| line.strip_prefix(key))
            };
            let last = |key| all(key).next_back().map(unquoted);
            Some(SettledFile {
                path: last(SETTLED_TRAILER)?,
                main_path: last(MAIN_PATH_TRAILER),
                ours_path: last(OURS_PATH_TRAILER),
                ours: all(OURS_TRAILER)
                    .filter_map(|id| Oid::from_str(id).ok())
                    .collect(),
                edited_by: all(EDITED_BY_TRAILER)
                    .flat_map(|names| names.split("; "))
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
                    .collect(),
            })
        })
        .collect()
}

/// The conflict `commit` settled, if it is one of the editor's merges; only
/// in `among`, if any are given.
fn resolved_conflict(
    repo: &Repository,
    commit: &git2::Commit,
    among: &[String],
) -> Option<ResolvedConflict> {
    if commit.parent_count() != 2 {
        return None;
    }
    let (parent, joined) = (commit.parent(0).ok()?, commit.parent(1).ok()?);
    let mut files = settled_files(commit.message().ok()?);
    files.retain(|file| among.is_empty() || among.contains(&file.path));
    if files.is_empty() {
        return None;
    }

    let mut resolved = ResolvedConflict {
        paths: Vec::new(),
        ours: BTreeMap::new(),
        theirs: BTreeMap::new(),
        ours_by: Vec::new(),
        theirs_by: Vec::new(),
    };
    let is_joined = |id: &Oid| {
        *id == joined.id() || repo.graph_descendant_of(joined.id(), *id).unwrap_or(false)
    };
    for (i, file) in files.iter().enumerate() {
        add_new(&mut resolved.ours_by, file.edited_by.iter().cloned());
        // Of a file settled twice, the last time counts.
        if files[i + 1..].iter().any(|later| later.path == file.path) {
            continue;
        }
        let kept = file.ours.iter().rev().filter(|id| is_joined(id));
        let kept = kept.copied().find_map(|id| Kept::read(repo, id).ok());
        let ours = KeptSide {
            commit: kept
                .as_ref()
                .map_or(joined.id(), |kept| kept.commit)
                .to_string(),
            path: file.ours_path.as_ref().unwrap_or(&file.path).clone(),
        };
        let theirs = match kept {
            // Not as it is before this commit: earlier ones can have taken
            // part of what it was settled with.
            Some(kept) => KeptSide {
                commit: kept.main.to_string(),
                path: kept.main_path.unwrap_or(kept.path),
            },
            // Older commits only say what the branch calls it, or not even that:
            // it still has it under the name the session renamed it from.
            None => KeptSide {
                commit: parent.id().to_string(),
                path: file
                    .main_path
                    .clone()
                    .or_else(|| name_before(repo, &joined, &ours.path).ok()?)
                    .unwrap_or_else(|| file.path.clone()),
            },
        };
        add_new(
            &mut resolved.theirs_by,
            authors_since(repo, &theirs, &ours).ok()?,
        );
        resolved.paths.push(file.path.clone());
        resolved.ours.insert(file.path.clone(), ours);
        resolved.theirs.insert(file.path.clone(), theirs);
    }
    Some(resolved)
}

/// Adds those of `more` that aren't in `names` yet.
fn add_new(names: &mut Vec<String>, more: impl IntoIterator<Item = String>) {
    for name in more {
        if !names.contains(&name) {
            names.push(name);
        }
    }
}

/// The commits of a branch from `from` back to its first one: of a merge, the
/// branch's own side.
fn first_parents<'r>(
    repo: &'r Repository,
    from: Oid,
) -> Result<impl Iterator<Item = git2::Commit<'r>>> {
    let newest = repo.find_commit(from)?;
    Ok(std::iter::successors(Some(newest), |commit| {
        commit.parent(0).ok()
    }))
}

/// What the branch had before `commit`; `None` if that is its first one.
fn tree_before<'r>(commit: &git2::Commit<'r>) -> Result<Option<git2::Tree<'r>>> {
    let parent = commit.parent(0).ok();
    Ok(parent.map(|parent| parent.tree()).transpose()?)
}

/// The name and email of who wrote a commit.
fn author_of(commit: &git2::Commit) -> (String, String) {
    let author = commit.author();
    (
        author.name().unwrap_or("Unknown").to_owned(),
        author.email().unwrap_or_default().to_owned(),
    )
}

/// The authors of the branch's commits to this file since the one the session's
/// side is on, which it was in conflict with: if none, that of the last one
/// until there.
fn authors_since(repo: &Repository, theirs: &KeptSide, ours: &KeptSide) -> Result<Vec<String>> {
    let newest = Oid::from_str(&theirs.commit)?;
    let fork = repo.merge_base(newest, Oid::from_str(&ours.commit)?)?;
    let version = |commit: &git2::Commit| -> Option<Oid> {
        let tree = commit.tree().ok()?;
        Some(tree.get_path(Path::new(&theirs.path)).ok()?.id())
    };
    let mut authors: Vec<String> = Vec::new();
    let mut is_past_fork = false;
    for commit in first_parents(repo, newest)?.take(FORK_SEARCH) {
        is_past_fork |= commit.id() == fork;
        if is_past_fork && !authors.is_empty() {
            break;
        }
        let Ok(parent) = commit.parent(0) else { break };
        if version(&commit) != version(&parent) {
            add_new(&mut authors, [author_of(&commit).0]);
        }
    }
    Ok(authors)
}

/// One commit on the default branch and what it changed.
#[derive(Debug)]
pub struct LogCommit {
    pub commit: String,
    /// The commit before it on the branch; `None` for the first one.
    pub parent: Option<String>,
    pub author: String,
    pub email: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
    pub summary: String,
    /// The whole description, which `summary` is the first paragraph of.
    pub message: String,
    pub files: Vec<ChangedFile>,
    /// What the files asked about that it changed were called in it.
    pub paths: Vec<String>,
    pub resolved: Option<ResolvedConflict>,
}

/// Which commits `log` keeps.
#[derive(Debug, Default)]
pub struct LogFilter {
    /// Only commits that changed one of these files, followed back through
    /// renames, or something in one of `folders`.
    pub paths: Vec<String>,
    pub folders: Vec<String>,
    /// Only what one of these did: people by the ids of their accounts, or
    /// authors by name.
    pub people: Vec<String>,
    pub authors: Vec<String>,
    /// The (lowercase) email addresses `people` commit under.
    pub emails: Vec<String>,
}

impl LogFilter {
    /// Whether these replaced files are among those asked about. `names` are all
    /// that the files asked about have had.
    pub fn keeps_replaced(&self, replaced: &Replaced, names: &[String]) -> bool {
        let is_about = |path: &String| names.contains(path) || self.is_in_folders(path);
        let is_by = self.is_anyones()
            || self.people.contains(&replaced.user)
            || self.authors.contains(&replaced.name);
        (self.is_anywhere() || replaced.paths.iter().any(is_about)) && is_by
    }

    fn is_by(&self, name: &str, email: &str) -> bool {
        self.is_anyones()
            || self.emails.contains(&email.to_lowercase())
            || self.authors.iter().any(|author| author == name)
    }

    pub fn is_empty(&self) -> bool {
        self.is_anywhere() && self.is_anyones()
    }

    fn is_anywhere(&self) -> bool {
        self.paths.is_empty() && self.folders.is_empty()
    }

    fn is_anyones(&self) -> bool {
        self.people.is_empty() && self.authors.is_empty()
    }

    fn is_in_folders(&self, path: &str) -> bool {
        self.folders.iter().any(|folder| is_inside(path, folder))
    }
}

/// What each commit says or changed, kept once worked out: comparing thousands of
/// commits takes seconds, and a commit never changes.
#[derive(Default)]
pub struct ChangesCache {
    files: Mutex<HashMap<Oid, Arc<[ChangedFile]>>>,
    lines: Mutex<HashMap<Oid, LineCounts>>,
    replaced: Mutex<HashMap<Oid, Arc<Replaced>>>,
}

/// How many lines a change adds and removes.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct LineCount {
    pub added: usize,
    pub removed: usize,
}

/// The line counts of a commit's text files, by path.
pub type LineCounts = BTreeMap<String, LineCount>;

/// What `cache` has for `commit`, worked out first if it has nothing yet.
fn cached<T: Clone>(
    cache: &Mutex<HashMap<Oid, T>>,
    commit: Oid,
    work_out: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if let Some(known) = cache.lock().unwrap().get(&commit) {
        return Ok(known.clone());
    }
    let found = work_out()?;
    cache.lock().unwrap().insert(commit, found.clone());
    Ok(found)
}

impl ChangesCache {
    fn of(&self, repo: &Repository, commit: &git2::Commit) -> Result<Arc<[ChangedFile]>> {
        cached(&self.files, commit.id(), || {
            Ok(commit_changes_of(repo, commit)?.into())
        })
    }

    pub(super) fn replaced(
        &self,
        commit: Oid,
        read: impl FnOnce() -> Result<Replaced>,
    ) -> Result<Arc<Replaced>> {
        cached(&self.replaced, commit, || Ok(Arc::new(read()?)))
    }

    pub fn lines_of(&self, repo: &Repository, commit: Oid) -> Result<LineCounts> {
        cached(&self.lines, commit, || {
            let commit = repo.find_commit(commit)?;
            count_lines_of(repo, &commit, &self.of(repo, &commit)?)
        })
    }
}

/// The line counts of the `files` that `commit` changed.
fn count_lines_of(
    repo: &Repository,
    commit: &git2::Commit,
    files: &[ChangedFile],
) -> Result<LineCounts> {
    let old = tree_before(commit)?;
    let new = commit.tree()?;
    // Links to other repositories have no content here.
    let read = |tree: &git2::Tree, path: &str| -> Option<Vec<u8>> {
        let entry = tree.get_path(Path::new(path)).ok()?;
        Some(repo.find_blob(entry.id()).ok()?.content().to_vec())
    };
    let mut lines = LineCounts::new();
    for file in files {
        let from = file.renamed_from().unwrap_or(&file.path);
        let before = old.as_ref().and_then(|tree| read(tree, from));
        let after = read(&new, &file.path);
        if before.is_none() && after.is_none() {
            continue;
        }
        let count = count_lines(before.unwrap_or_default(), after.unwrap_or_default())?;
        if let Some(count) = count {
            lines.insert(file.path.clone(), count);
        }
    }
    Ok(lines)
}

/// `None` unless both are text.
fn count_lines(before: Vec<u8>, after: Vec<u8>) -> Result<Option<LineCount>> {
    let (Some(before), Some(after)) = (text_lines(before), text_lines(after)) else {
        return Ok(None);
    };
    let (before, after) = (before.as_bytes(), after.as_bytes());
    let patch = git2::Patch::from_buffers(before, None, after, None, None)?;
    let (_, added, removed) = patch.line_stats()?;
    Ok(Some(LineCount { added, removed }))
}

/// Text with every line ended the same way, also the last: only what a line
/// says makes it another line, as in the comparisons the page shows.
fn text_lines(content: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(content).ok()?;
    if text.contains('\0') {
        return None;
    }
    let mut text = text.replace("\r\n", "\n");
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    Some(text)
}

/// What the file called `path` at `head` was called at `commit`, an earlier
/// commit on the branch. `None` if it wasn't there yet.
pub fn name_at(repo: &Repository, head: Oid, commit: Oid, path: &str) -> Result<Option<String>> {
    let mut name = path.to_owned();
    for at in first_parents(repo, head)? {
        if at.id() == commit {
            return Ok(Some(name));
        }
        let Ok(parent) = at.parent(0) else { break };
        if has_file(repo, &at, &name)? && !has_file(repo, &parent, &name)? {
            let Some(before) = name_before(repo, &at, &name)? else {
                break;
            };
            name = before;
        }
    }
    Ok(None)
}

fn has_file(repo: &Repository, commit: &git2::Commit, path: &str) -> Result<bool> {
    Ok(file_entry(repo, commit.id(), path)?.is_some())
}

/// What the file that `commit` renamed to `path` was called before it.
fn name_before(repo: &Repository, commit: &git2::Commit, path: &str) -> Result<Option<String>> {
    let files = commit_changes_of(repo, commit)?;
    let file = files.iter().find(|file| file.path == path);
    Ok(file.and_then(ChangedFile::renamed_from).map(str::to_owned))
}

/// What a file that isn't at `head` any more is called there: `path` is its name
/// at `commit`, or its last one if `commit` isn't on the branch itself. `None` if
/// it was deleted.
pub fn name_since(repo: &Repository, head: Oid, commit: Oid, path: &str) -> Result<Option<String>> {
    let mut since = None;
    for (i, at) in first_parents(repo, head)?.enumerate() {
        if since.is_none() && has_file(repo, &at, path)? {
            since = Some(i);
        }
        if at.id() == commit {
            since = Some(i);
            break;
        }
    }
    let later: Vec<_> = first_parents(repo, head)?
        .take(since.unwrap_or(0))
        .collect();

    let mut name = path.to_owned();
    for commit in later.iter().rev() {
        if has_file(repo, commit, &name)? {
            continue;
        }
        let mut files = commit_changes_of(repo, commit)?.into_iter();
        let Some(renamed) = files.find(|file| file.renamed_from() == Some(&*name)) else {
            return Ok(None);
        };
        name = renamed.path;
    }
    Ok(Some(name))
}

/// What `commit` changed relative to the commit before it on the branch. A
/// file moved without much editing is one renamed file.
pub fn commit_changes_of(repo: &Repository, commit: &git2::Commit) -> Result<Vec<ChangedFile>> {
    let old = tree_before(commit)?;
    let mut diff = repo.diff_tree_to_tree(old.as_ref(), Some(&commit.tree()?), None)?;
    diff.find_similar(Some(git2::DiffFindOptions::new().renames(true)))?;
    let mut files = Vec::new();
    for delta in diff.deltas() {
        let name = |file: git2::DiffFile| file.path().and_then(Path::to_str).map(str::to_owned);
        // A deleted file is its own new file too.
        let Some(path) = name(delta.new_file()) else {
            continue;
        };
        let kind = match delta.status() {
            git2::Delta::Added => ChangeKind::Added,
            git2::Delta::Deleted => ChangeKind::Deleted,
            // An old name that isn't text can't be told.
            git2::Delta::Renamed => name(delta.old_file())
                .map_or(ChangeKind::Added, |from| ChangeKind::Renamed { from }),
            _ => ChangeKind::Modified,
        };
        files.push(ChangedFile { path, kind });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// One change of a commit to a file: lines `from` to `to` (counted from 0, the
/// last one not included) took the place of `old_from` to `old_to` of the
/// version before it.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct ChangedLines {
    pub from: usize,
    pub to: usize,
    pub old_from: usize,
    pub old_to: usize,
}

pub enum Undone {
    /// The file without the change; `None` if there is no file without it.
    To(Option<Entry>),
    /// What the commit changed was edited since.
    Clashes(Held),
}

/// The file `path` at `tip` without what `commit` changed in it, or without
/// just `change`; `asked` is its name at `commit`. `None` if the commit
/// didn't change it.
pub fn undo(
    repo: &Repository,
    commit: Oid,
    asked: &str,
    change: Option<ChangedLines>,
    tip: Oid,
    path: &str,
) -> Result<Option<Undone>> {
    let commit = repo.find_commit(commit)?;
    let files = commit_changes_of(repo, &commit)?;
    let Some(file) = files.into_iter().find(|file| file.path == asked) else {
        return Ok(None);
    };
    let after = file_entry(repo, commit.id(), asked)?;
    let name = file.renamed_from().unwrap_or(asked);
    let before = tree_before(&commit)?.and_then(|tree| file_at(&tree, name));
    let now = file_entry(repo, tip, path)?;
    let read = |entry: Option<Entry>| {
        let (id, mode) = entry?;
        Some((held::text(repo, (id, mode))?, mode))
    };
    let clash = |theirs: Option<Entry>| -> Result<Option<Undone>> {
        Ok(Some(Undone::Clashes(Held {
            path: path.to_owned(),
            name: format!("Before “{}”", commit.summary()?.unwrap_or_default()),
            is_main: false,
            theirs_path: None,
            base: after,
            mine: now,
            theirs,
            is_settled: false,
        })))
    };
    // The version that `commit` would have made without what is undone.
    let without = match change {
        Some(change) => {
            let (Some((old, _)), Some((new, mode))) = (read(before), read(after)) else {
                return clash(before);
            };
            let Some(text) = put_lines_back(&old, &new, change) else {
                return Ok(None);
            };
            Some((repo.blob(text.as_bytes())?, mode))
        }
        None => before,
    };
    if now == after || now == without {
        return Ok(Some(Undone::To(without)));
    }
    let (Some((after, after_mode)), Some((now, now_mode)), Some((text, mode))) =
        (read(after), read(now), read(without))
    else {
        return clash(without);
    };
    let Some(undone) = parts::also(&after, &now, &text)? else {
        return clash(without);
    };
    // The mode merges like the text: undone unless it was changed since.
    let mode = if now_mode == after_mode {
        mode
    } else {
        now_mode
    };
    let undone = (repo.blob(undone.as_bytes())?, mode);
    Ok(Some(Undone::To(Some(undone))))
}

/// `after` with one change taken back; `None` if there are no such lines.
fn put_lines_back(before: &str, after: &str, change: ChangedLines) -> Option<String> {
    let old: Vec<_> = before.split_inclusive('\n').collect();
    let new: Vec<_> = after.split_inclusive('\n').collect();
    let back = old.get(change.old_from..change.old_to)?;
    new.get(change.from..change.to)?;
    Some(parts::join(
        &[&new[..change.from], back, &new[change.to..]].concat(),
    ))
}

fn log_commit(
    repo: &Repository,
    changes: &ChangesCache,
    commit: &git2::Commit,
    among: &[String],
) -> Result<LogCommit> {
    let (author, email) = author_of(commit);
    Ok(LogCommit {
        commit: commit.id().to_string(),
        parent: commit.parent_id(0).ok().map(|id| id.to_string()),
        author,
        email,
        time: commit.time().seconds(),
        summary: commit
            .summary()
            .ok()
            .flatten()
            .unwrap_or_default()
            .to_owned(),
        message: String::from_utf8_lossy(commit.message_bytes()).into_owned(),
        files: changes.of(repo, commit)?.to_vec(),
        paths: Vec::new(),
        resolved: resolved_conflict(repo, commit, among),
    })
}

/// One commit of the branch's history with what it changed.
pub fn commit_details(repo: &Repository, commit: Oid) -> Result<LogCommit> {
    log_commit(
        repo,
        &ChangesCache::default(),
        &repo.find_commit(commit)?,
        &[],
    )
}

/// The branch's commits leading up to `from` that pass `filter`, newest
/// first, looking at no more than `limit` commits. Ones that didn't touch the
/// files or folders asked about are cheap to pass over, so they don't count.
/// Also returns every name the files asked about have had.
pub fn log(
    repo: &Repository,
    changes: &ChangesCache,
    from: Oid,
    filter: &LogFilter,
    limit: usize,
) -> Result<(Vec<LogCommit>, Vec<String>)> {
    let mut following = filter.paths.clone();
    let mut names = following.clone();
    let mut commits = Vec::new();
    let mut seen = 0;
    for commit in first_parents(repo, from)? {
        if seen == limit {
            break;
        }
        if !filter.is_anywhere() {
            let tree = commit.tree()?;
            let before = tree_before(&commit)?;
            let is_touched = |path: &String| {
                let before = before.as_ref().and_then(|tree| entry_at(tree, path));
                entry_at(&tree, path) != before
            };
            let is_touched = following.iter().chain(&filter.folders).any(is_touched);
            if !is_touched && resolved_conflict(repo, &commit, &following).is_none() {
                continue;
            }
        }
        seen += 1;
        let mut entry = log_commit(repo, changes, &commit, &following)?;

        let mut is_about = filter.is_anywhere();
        for path in &mut following {
            let touched = entry.files.iter().find(|f| f.path == *path);
            let renamed_away = entry.files.iter().any(|f| f.renamed_from() == Some(path));
            let resolved = entry.resolved.as_ref();
            let is_resolved = resolved.is_some_and(|resolved| resolved.paths.contains(path));
            if touched.is_none() && !renamed_away && !is_resolved {
                continue;
            }
            is_about = true;
            if !entry.paths.contains(path) {
                entry.paths.push(path.clone());
            }
            // Before this commit the file had another name.
            if let Some(from) = touched.and_then(ChangedFile::renamed_from) {
                if !names.iter().any(|name| name == from) {
                    names.push(from.to_owned());
                }
                *path = from.to_owned();
            }
        }
        let in_folders = |path: &str| filter.is_in_folders(path);
        let mut files = entry.files.iter();
        is_about |= files.any(|f| in_folders(&f.path) || f.renamed_from().is_some_and(in_folders));
        if is_about && filter.is_by(&entry.author, &entry.email) {
            commits.push(entry);
        }
    }
    Ok((commits, names))
}

/// The nearest commit in `listed`, from this one back along first parents.
pub fn first_listed(
    repo: &Repository,
    from: &str,
    listed: &HashSet<&str>,
) -> Result<Option<String>> {
    let mut ids = first_parents(repo, Oid::from_str(from)?)?.map(|commit| commit.id().to_string());
    Ok(ids.find(|id| listed.contains(id.as_str())))
}

/// Each other branch's own commits, newest first: from its newest back to one
/// that is on `main` or that a branch before it already has.
pub fn branch_logs(
    repo: &Repository,
    changes: &ChangesCache,
    main: Oid,
    limit: usize,
) -> Result<Vec<Vec<LogCommit>>> {
    let mut seen = HashSet::new();
    let mut logs = Vec::new();
    for (_, head) in super::other_branches(repo)? {
        let mut log = Vec::new();
        for commit in first_parents(repo, head)? {
            let id = commit.id();
            if seen.len() == limit
                || id == main
                || repo.graph_descendant_of(main, id)?
                || !seen.insert(id)
            {
                break;
            }
            log.push(log_commit(repo, changes, &commit, &[])?);
        }
        logs.push(log);
    }
    Ok(logs)
}

/// The name and email of everyone who wrote the branch's last `limit` commits
/// leading up to `from`, latest first.
pub fn authors(repo: &Repository, from: Oid, limit: usize) -> Result<Vec<(String, String)>> {
    let mut seen = HashSet::new();
    let authors = first_parents(repo, from)?
        .take(limit)
        .map(|commit| author_of(&commit));
    Ok(authors.filter(|who| seen.insert(who.clone())).collect())
}

/// Which of `paths` are something else in the open commit than at `seen`, with
/// the names of who changed them on the default branch since. `seen` can be an
/// earlier open commit or one of the branch's own.
pub fn changed_since(
    repo: &Repository,
    changes: &ChangesCache,
    seen: Oid,
    open: Open,
    paths: Vec<String>,
) -> Result<Vec<(String, Vec<String>)>> {
    let Ok(then) = repo.find_commit(seen).and_then(|commit| commit.tree()) else {
        return Ok(paths.into_iter().map(|path| (path, Vec::new())).collect());
    };
    let now = tree_of(repo, open.id)?;
    let is_changed = |path: &String| file_at(&then, path) != file_at(&now, path);
    let mut changed: Vec<(String, Vec<String>)> = paths
        .into_iter()
        .filter(is_changed)
        .map(|path| (path, Vec::new()))
        .collect();
    let mut walk = repo.revwalk()?;
    walk.simplify_first_parent()?;
    walk.push(open.main)?;
    walk.hide(Open::read(repo, seen).map_or(seen, |seen| seen.main))?;
    for commit in walk {
        let commit = repo.find_commit(commit?)?;
        let files = changes.of(repo, &commit)?;
        for (path, by) in &mut changed {
            let is_about =
                |file: &ChangedFile| file.path == *path || file.renamed_from() == Some(path);
            if files.iter().any(is_about) {
                let names = people(&commit).into_iter();
                by.extend(names.filter(|name| !by.contains(name)).collect::<Vec<_>>());
            }
        }
    }
    Ok(changed)
}

/// What a commit's message says after its first paragraph, without the lines
/// at its end that are there for programs.
pub fn body_of(message: &str) -> String {
    const FOR_PROGRAMS: [&str; 7] = [
        SETTLED_TRAILER,
        MAIN_PATH_TRAILER,
        EDITED_BY_TRAILER,
        OURS_PATH_TRAILER,
        OURS_TRAILER,
        "Co-authored-by: ",
        "Signed-off-by: ",
    ];
    let message: Vec<&str> = message
        .lines()
        .map(|line| if line.trim().is_empty() { "" } else { line })
        .collect();
    let message = message.join("\n");
    let Some((_, body)) = message.trim().split_once("\n\n") else {
        return String::new();
    };
    let body = body.trim_matches('\n');
    let (text, last) = body.rsplit_once("\n\n").unwrap_or(("", body));
    if !are_trailers(last) {
        return body.to_owned();
    }
    let is_for_programs = |trailer: &[&str]| {
        FOR_PROGRAMS.iter().any(|start| {
            let key = trailer[0].get(..start.len());
            key.is_some_and(|key| key.eq_ignore_ascii_case(start))
        })
    };
    // A trailer is a line and those that go on with its value.
    let lines: Vec<&str> = last.lines().collect();
    let trailers = lines.chunk_by(|_, next| goes_on(next));
    let kept: Vec<&[&str]> = trailers
        .filter(|trailer| !is_for_programs(trailer))
        .collect();
    format!("{text}\n\n{}", kept.concat().join("\n"))
        .trim_matches('\n')
        .to_owned()
}

/// The names of everyone a commit is by.
fn people(commit: &git2::Commit) -> Vec<String> {
    let author = String::from_utf8_lossy(commit.author().name_bytes()).into_owned();
    let message = String::from_utf8_lossy(commit.message_bytes());
    let others = message.lines().filter_map(|line| {
        let (name, _) = line.strip_prefix("Co-authored-by: ")?.split_once(" <")?;
        Some(name.to_owned())
    });
    [author].into_iter().chain(others).collect()
}

/// Every path a file has had in the branch's last `limit` commits leading up
/// to `from`, deleted ones included.
pub fn paths(
    repo: &Repository,
    changes: &ChangesCache,
    from: Oid,
    limit: usize,
) -> Result<BTreeSet<String>> {
    let mut paths: BTreeSet<String> = list_files(repo, from)?
        .into_iter()
        .map(|file| file.path)
        .collect();
    for commit in first_parents(repo, from)?.take(limit) {
        for file in changes.of(repo, &commit)?.iter() {
            paths.insert(file.path.clone());
            paths.extend(file.renamed_from().map(str::to_owned));
        }
    }
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::super::{
        tests::{fixture, outside, put},
        *,
    };
    use super::*;

    #[test]
    fn lines_are_counted_in_text_only() {
        let count = |before: &[u8], after: &[u8]| {
            let count = count_lines(before.to_vec(), after.to_vec()).unwrap();
            count.map(|c| (c.added, c.removed))
        };
        assert_eq!(count(b"a\nb\nc\n", b"a\nB\nc\nd\n"), Some((2, 1)));
        assert_eq!(count(b"", b"a\nb"), Some((2, 0)));
        // Adding a line after one without a line break doesn't change that one.
        assert_eq!(count(b"a", b"a\nb\n"), Some((1, 0)));
        assert_eq!(count(b"a\r\nb", b"a\r\nb\r\nc\r\n"), Some((1, 0)));
        assert_eq!(count(b"a\r\nb", b"a\nb\r\n"), Some((0, 0)));
        assert_eq!(count(b"a\n", b"a\n"), Some((0, 0)));
        assert_eq!(count(b"a\n", b"\xff\xfe"), None);
        assert_eq!(count(b"a\0", b"a\n"), None);
    }

    #[test]
    fn a_body_is_what_people_wrote_below_the_summary() {
        let body = "Bob asked.\n\n- North\n- South";
        assert_eq!(body_of("Move the rooms\nagain"), "");
        assert_eq!(body_of(&format!("Move the rooms\n\n{body}\n")), body);
        let settled = [format!("{SETTLED_TRAILER}main.typ")];
        let message = with_trailers(&format!("Move the rooms\n\n{body}"), &settled);
        assert_eq!(body_of(&message), body);
        assert_eq!(body_of(&with_trailers("Move the rooms", &settled)), "");
        assert_eq!(
            body_of("Move\r\n\r\nNote: bring chairs\r\n"),
            "Note: bring chairs"
        );
        let example = "To credit Bob, end with:\nCo-authored-by: Bob <bob@example.com>";
        assert_eq!(body_of(&format!("Say how\n\n{example}")), example);
        let message = with_trailers(&format!("Say how\n\n{example}"), &settled);
        assert_eq!(body_of(&message), example);
        assert_eq!(
            body_of("Move\n\nCo-authored-by: Bob <b@c.d>\nReviewed-by: Al"),
            "Reviewed-by: Al"
        );
        assert_eq!(body_of("Move\n  \nBob asked."), "Bob asked.");
        assert_eq!(body_of("Move\n\nCo-Authored-By: Bob <b@c.d>"), "");
        assert_eq!(
            body_of("Move\n\nReviewed-by: Al\n and Cy\nSigned-off-by: Bob\n <b@c.d>"),
            "Reviewed-by: Al\n and Cy"
        );
    }

    #[test]
    fn commits_elsewhere_dont_use_up_the_look_back_of_a_files_history() {
        let (_dir, _remote, repo) = fixture();
        let mut head = branch_head(&repo, "main").unwrap();
        for content in ["one", "two", "three"] {
            head = outside(&repo, &[put("main.typ", content)]);
        }
        let summaries = |filter: LogFilter| -> Vec<String> {
            let (commits, _) = log(&repo, &ChangesCache::default(), head, &filter, 1).unwrap();
            commits.into_iter().map(|commit| commit.summary).collect()
        };
        assert_eq!(summaries(LogFilter::default()), ["outside"]);
        let paths = vec!["lib/util.typ".to_owned()];
        assert_eq!(
            summaries(LogFilter {
                paths,
                ..Default::default()
            }),
            ["Initial"]
        );
        let folders = vec!["lib".to_owned()];
        assert_eq!(
            summaries(LogFilter {
                folders,
                ..Default::default()
            }),
            ["Initial"]
        );
    }
}
