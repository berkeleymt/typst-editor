//! Reading the commits of a branch.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;

use super::compare::compare_lines;
use super::held::{self, Held};
use super::settled::Kept;
use super::{
    ChangeKind, ChangedFile, EDITED_BY_TRAILER, Entry, MAIN_PATH_TRAILER, OURS_PATH_TRAILER,
    OURS_TRAILER, Open, Replaced, SETTLED_TRAILER, are_trailers, content_entry, entry_at, file_at,
    file_entry, goes_on, is_inside, list_files, tree_of, unquoted,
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
    let mut paths: Vec<String> = Vec::new();
    let mut ours_by: Vec<String> = Vec::new();
    let mut main_paths: BTreeMap<String, String> = BTreeMap::new();
    let mut ours: BTreeMap<String, KeptSide> = BTreeMap::new();
    let mut theirs: BTreeMap<String, KeptSide> = BTreeMap::new();
    let mut wanted = false;
    for line in commit.message().ok()?.lines() {
        if let Some(settled) = line.strip_prefix(SETTLED_TRAILER) {
            let settled = unquoted(settled);
            wanted = among.is_empty() || among.contains(&settled);
            if wanted {
                let side = KeptSide {
                    commit: joined.id().to_string(),
                    path: settled.clone(),
                };
                ours.insert(settled.clone(), side);
                theirs.remove(&settled);
                paths.retain(|path| *path != settled);
                paths.push(settled);
            }
        } else if let Some(main_path) = line.strip_prefix(MAIN_PATH_TRAILER)
            && wanted
            && let Some(path) = paths.last()
        {
            main_paths.insert(path.clone(), unquoted(main_path));
        } else if let Some(named) = line.strip_prefix(OURS_PATH_TRAILER)
            && wanted
            && let Some(side) = paths.last().and_then(|path| ours.get_mut(path))
        {
            side.path = unquoted(named);
        } else if let Some(kept) = line.strip_prefix(OURS_TRAILER)
            && wanted
            && let Some(path) = paths.last()
            && let Some(side) = ours.get_mut(path)
            && let Ok(kept) = Oid::from_str(kept)
            && (kept == joined.id() || repo.graph_descendant_of(joined.id(), kept).unwrap_or(false))
            && let Ok(kept) = Kept::read(repo, kept)
        {
            side.commit = kept.commit.to_string();
            // Not as it is before this commit: earlier ones can have taken
            // part of what it was settled with.
            let main = KeptSide {
                commit: kept.main.to_string(),
                path: kept.main_path.unwrap_or(kept.path),
            };
            theirs.insert(path.clone(), main);
        } else if let Some(names) = line.strip_prefix(EDITED_BY_TRAILER)
            && wanted
        {
            for name in names.split("; ").filter(|name| !name.is_empty()) {
                if !ours_by.iter().any(|n| n == name) {
                    ours_by.push(name.to_owned());
                }
            }
        }
    }
    if paths.is_empty() {
        return None;
    }

    // Older commits only say what the branch calls it, or not even that: it
    // still has it under the name the session renamed it from.
    let renamed = commit_changes_of(repo, &joined).unwrap_or_default();
    let mut theirs_by: Vec<String> = Vec::new();
    for path in &paths {
        let ours = &ours[path];
        let theirs = theirs.entry(path.clone()).or_insert_with(|| {
            let file = renamed.iter().find(|file| file.path == ours.path);
            let from = file.and_then(ChangedFile::renamed_from);
            let main_path = main_paths.get(path).map(String::as_str).or(from);
            KeptSide {
                commit: parent.id().to_string(),
                path: main_path.unwrap_or(path).to_owned(),
            }
        });
        for name in authors_since(repo, theirs, ours).ok()? {
            if !theirs_by.contains(&name) {
                theirs_by.push(name);
            }
        }
    }
    Some(ResolvedConflict {
        paths,
        ours,
        theirs,
        ours_by,
        theirs_by,
    })
}

/// The authors of the branch's commits to this file since the one the session's
/// side is on, which it was in conflict with: if none, that of the last one
/// until there.
fn authors_since(repo: &Repository, theirs: &KeptSide, ours: &KeptSide) -> Result<Vec<String>> {
    let mut at = repo.find_commit(Oid::from_str(&theirs.commit)?)?;
    let fork = repo.merge_base(at.id(), Oid::from_str(&ours.commit)?)?;
    let version = |commit: &git2::Commit| -> Option<Oid> {
        let tree = commit.tree().ok()?;
        Some(tree.get_path(Path::new(&theirs.path)).ok()?.id())
    };
    let mut authors: Vec<String> = Vec::new();
    let mut is_past_fork = false;
    for _ in 0..FORK_SEARCH {
        is_past_fork |= at.id() == fork;
        if is_past_fork && !authors.is_empty() {
            break;
        }
        let Ok(parent) = at.parent(0) else { break };
        if version(&at) != version(&parent) {
            let name = at.author().name().unwrap_or("Unknown").to_owned();
            if !authors.contains(&name) {
                authors.push(name);
            }
        }
        at = parent;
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

impl ChangesCache {
    fn of(&self, repo: &Repository, commit: &git2::Commit) -> Result<Arc<[ChangedFile]>> {
        if let Some(files) = self.files.lock().unwrap().get(&commit.id()) {
            return Ok(files.clone());
        }
        let files: Arc<[ChangedFile]> = commit_changes_of(repo, commit)?.into();
        self.files
            .lock()
            .unwrap()
            .insert(commit.id(), files.clone());
        Ok(files)
    }

    pub(super) fn replaced(
        &self,
        commit: Oid,
        read: impl FnOnce() -> Result<Replaced>,
    ) -> Result<Arc<Replaced>> {
        if let Some(replaced) = self.replaced.lock().unwrap().get(&commit) {
            return Ok(replaced.clone());
        }
        let replaced = Arc::new(read()?);
        let mut known = self.replaced.lock().unwrap();
        known.insert(commit, replaced.clone());
        Ok(replaced)
    }

    pub fn lines_of(&self, repo: &Repository, commit: Oid) -> Result<LineCounts> {
        if let Some(lines) = self.lines.lock().unwrap().get(&commit) {
            return Ok(lines.clone());
        }
        let commit = repo.find_commit(commit)?;
        let new = commit.tree()?;
        let old = commit.parent(0).ok().map(|c| c.tree()).transpose()?;
        // Links to other repositories have no content here.
        let read = |tree: &git2::Tree, path: &str| -> Option<Vec<u8>> {
            let entry = tree.get_path(Path::new(path)).ok()?;
            Some(repo.find_blob(entry.id()).ok()?.content().to_vec())
        };
        let mut lines = LineCounts::new();
        for file in self.of(repo, &commit)?.iter() {
            let from = file.renamed_from().unwrap_or(&file.path);
            let before = old.as_ref().and_then(|tree| read(tree, from));
            let after = read(&new, &file.path);
            if before.is_none() && after.is_none() {
                continue;
            }
            let count = count_lines(before.unwrap_or_default(), after.unwrap_or_default());
            if let Some(count) = count {
                lines.insert(file.path.clone(), count);
            }
        }
        let id = commit.id();
        self.lines.lock().unwrap().insert(id, lines.clone());
        Ok(lines)
    }
}

/// `None` unless both are text.
fn count_lines(before: Vec<u8>, after: Vec<u8>) -> Option<LineCount> {
    let (Some(before), Some(after)) = (text_lines(before), text_lines(after)) else {
        return None;
    };
    let [old, new] = [&before, &after].map(|text| text.split_terminator('\n').collect::<Vec<_>>());
    let changes = compare_lines(&old, &new);
    Some(LineCount {
        added: changes.iter().map(|c| c.to_b - c.from_b).sum(),
        removed: changes.iter().map(|c| c.to_a - c.from_a).sum(),
    })
}

/// Text with every line ended the same way, also the last: only what a line
/// says makes it another line, as in the comparisons the page shows.
fn text_lines(content: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(content).ok()?;
    if text.contains('\0') {
        return None;
    }
    let mut text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned();
    while text.contains("\r\n") {
        text = text.replace("\r\n", "\n");
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    Some(text)
}

/// What the file called `path` at `head` was called at `commit`, an earlier
/// commit on the branch. `None` if it wasn't there yet.
pub fn name_at(repo: &Repository, head: Oid, commit: Oid, path: &str) -> Result<Option<String>> {
    let has = |commit: &git2::Commit, name: &str| -> Result<bool> {
        Ok(file_entry(repo, commit.id(), name)?.is_some())
    };
    let mut name = path.to_owned();
    let mut at = repo.find_commit(head)?;
    while at.id() != commit {
        let Ok(parent) = at.parent(0) else {
            return Ok(None);
        };
        if has(&at, &name)? && !has(&parent, &name)? {
            let changes = commit_changes_of(repo, &at)?;
            let Some(from) = changes
                .iter()
                .find(|file| file.path == name)
                .and_then(ChangedFile::renamed_from)
            else {
                return Ok(None);
            };
            name = from.to_owned();
        }
        at = parent;
    }
    Ok(Some(name))
}

/// What a file that isn't at `head` any more is called there: `path` is its name
/// at `commit`, or its last one if `commit` is `None` or not on the branch
/// itself. `None` if it was deleted.
pub fn name_since(
    repo: &Repository,
    head: Oid,
    commit: Option<Oid>,
    path: &str,
) -> Result<Option<String>> {
    // The commits after the one to start from, latest first.
    let mut later = Vec::new();
    let mut since_last = None;
    let mut at = repo.find_commit(head)?;
    loop {
        if since_last.is_none() && file_entry(repo, at.id(), path)?.is_some() {
            since_last = Some(later.len());
            if commit.is_none() {
                break;
            }
        }
        if Some(at.id()) == commit {
            since_last = Some(later.len());
            break;
        }
        let Ok(parent) = at.parent(0) else {
            break;
        };
        later.push(std::mem::replace(&mut at, parent));
    }
    later.truncate(since_last.unwrap_or(0));

    let mut name = path.to_owned();
    for commit in later.iter().rev() {
        if file_entry(repo, commit.id(), &name)?.is_some() {
            continue;
        }
        let changes = commit_changes_of(repo, commit)?;
        let Some(renamed) = changes
            .into_iter()
            .find(|file| file.renamed_from() == Some(&*name))
        else {
            return Ok(None);
        };
        name = renamed.path;
    }
    Ok(Some(name))
}

/// What `commit` changed relative to the commit before it on the branch. A
/// file moved without much editing is one renamed file.
pub fn commit_changes_of(repo: &Repository, commit: &git2::Commit) -> Result<Vec<ChangedFile>> {
    let old = match commit.parent(0) {
        Ok(parent) => Some(parent.tree()?),
        Err(_) => None,
    };
    let mut diff = repo.diff_tree_to_tree(old.as_ref(), Some(&commit.tree()?), None)?;
    diff.find_similar(Some(git2::DiffFindOptions::new().renames(true)))?;
    let mut files = Vec::new();
    for delta in diff.deltas() {
        let name = |file: git2::DiffFile| file.path().and_then(Path::to_str).map(str::to_owned);
        let (path, kind) = match delta.status() {
            git2::Delta::Added => (name(delta.new_file()), ChangeKind::Added),
            git2::Delta::Deleted => (name(delta.old_file()), ChangeKind::Deleted),
            git2::Delta::Renamed => (
                name(delta.new_file()),
                // An old name that isn't text can't be told.
                name(delta.old_file())
                    .map_or(ChangeKind::Added, |from| ChangeKind::Renamed { from }),
            ),
            _ => (name(delta.new_file()), ChangeKind::Modified),
        };
        if let Some(path) = path {
            files.push(ChangedFile { path, kind });
        }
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
    let before = match (&file.kind, commit.parent(0)) {
        (ChangeKind::Added, _) | (_, Err(_)) => None,
        (_, Ok(parent)) => {
            let name = file.renamed_from().unwrap_or(asked);
            file_entry(repo, parent.id(), name)?
        }
    };
    let now = file_entry(repo, tip, path)?;
    if change.is_none() && (now == after || now == before) {
        return Ok(Some(Undone::To(before)));
    }
    let mode = |entry: Option<Entry>| entry.map(|(_, mode)| mode);
    let (mode_before, mode_after, mode_now) = (mode(before), mode(after), mode(now));
    let clash = |theirs: Option<Entry>| -> Result<Undone> {
        Ok(Undone::Clashes(Held {
            path: path.to_owned(),
            name: format!("Before “{}”", commit.summary()?.unwrap_or_default()),
            is_main: false,
            theirs_path: None,
            base: after,
            mine: now,
            theirs,
            is_settled: false,
        }))
    };
    let text = |entry: Option<Entry>| held::text(repo, entry?);
    let (Some(before_text), Some(after_text)) = (text(before), text(after)) else {
        return clash(before).map(Some);
    };
    let without = match change {
        Some(change) => match put_lines_back(&before_text, &after_text, change) {
            Some(text) => text,
            None => return Ok(None),
        },
        None => before_text,
    };
    let mode_without = if change.is_some() {
        mode_after
    } else {
        mode_before
    };
    let theirs = Some((
        repo.blob(without.as_bytes())?,
        mode_without.unwrap_or(git2::FileMode::Blob.into()),
    ));
    let Some(now_text) = text(now) else {
        return clash(theirs).map(Some);
    };
    let Some(undone) = parts::also(&after_text, &now_text, &without)? else {
        return clash(theirs).map(Some);
    };
    let mut entry = content_entry(repo, tip, path, undone.as_bytes())?;
    if let (None, Some(mode)) = (change, mode_before)
        && mode_now == mode_after
    {
        entry.1 = mode;
    }
    Ok(Some(Undone::To(Some(entry))))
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
    let author = commit.author();
    Ok(LogCommit {
        commit: commit.id().to_string(),
        parent: commit.parent_id(0).ok().map(|id| id.to_string()),
        author: author.name().unwrap_or("Unknown").to_owned(),
        email: author.email().unwrap_or_default().to_owned(),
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
    let mut next = Some(repo.find_commit(from)?);
    let mut seen = 0;
    while let Some(commit) = next {
        if seen == limit {
            break;
        }
        next = commit.parent(0).ok();
        if !filter.is_anywhere() {
            let tree = commit.tree()?;
            let before = next.as_ref().map(|parent| parent.tree()).transpose()?;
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
    let mut next = Some(repo.find_commit(Oid::from_str(from)?)?);
    while let Some(commit) = next {
        let id = commit.id().to_string();
        if listed.contains(id.as_str()) {
            return Ok(Some(id));
        }
        next = commit.parent(0).ok();
    }
    Ok(None)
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
        let mut next = Some(repo.find_commit(head)?);
        while let Some(commit) = next {
            let id = commit.id();
            if seen.len() == limit
                || id == main
                || repo.graph_descendant_of(main, id)?
                || !seen.insert(id)
            {
                break;
            }
            log.push(log_commit(repo, changes, &commit, &[])?);
            next = commit.parent(0).ok();
        }
        logs.push(log);
    }
    Ok(logs)
}

/// The name and email of everyone who wrote the branch's last `limit` commits
/// leading up to `from`, latest first.
pub fn authors(repo: &Repository, from: Oid, limit: usize) -> Result<Vec<(String, String)>> {
    let mut seen = HashSet::new();
    let mut authors = Vec::new();
    let mut next = Some(repo.find_commit(from)?);
    for _ in 0..limit {
        let Some(commit) = next else { break };
        let author = commit.author();
        let who = (
            author.name().unwrap_or("Unknown").to_owned(),
            author.email().unwrap_or_default().to_owned(),
        );
        if seen.insert(who.clone()) {
            authors.push(who);
        }
        next = commit.parent(0).ok();
    }
    Ok(authors)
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
                let names = people(&commit)?.into_iter();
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
    let mut is_kept = true;
    let kept: Vec<&str> = last
        .lines()
        .filter(|line| {
            if !goes_on(line) {
                is_kept = !FOR_PROGRAMS.iter().any(|start| {
                    line.get(..start.len())
                        .is_some_and(|key| key.eq_ignore_ascii_case(start))
                });
            }
            is_kept
        })
        .collect();
    format!("{text}\n\n{}", kept.join("\n"))
        .trim_matches('\n')
        .to_owned()
}

/// The names of everyone a commit is by.
fn people(commit: &git2::Commit) -> Result<Vec<String>> {
    let author = String::from_utf8_lossy(commit.author().name_bytes()).into_owned();
    let message = String::from_utf8_lossy(commit.message_bytes());
    let others = message.lines().filter_map(|line| {
        let (name, _) = line.strip_prefix("Co-authored-by: ")?.split_once(" <")?;
        Some(name.to_owned())
    });
    Ok([author].into_iter().chain(others).collect())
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
    let mut next = Some(repo.find_commit(from)?);
    for _ in 0..limit {
        let Some(commit) = next else { break };
        next = commit.parent(0).ok();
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
            let count = count_lines(before.to_vec(), after.to_vec());
            count.map(|c| (c.added, c.removed))
        };
        assert_eq!(count(b"a\nb\nc\n", b"a\nB\nc\nd\n"), Some((2, 1)));
        assert_eq!(count(b"", b"a\nb"), Some((2, 0)));
        // Adding a line after one without a line break doesn't change that one.
        assert_eq!(count(b"a", b"a\nb\n"), Some((1, 0)));
        assert_eq!(count(b"a\r\nb", b"a\r\nb\r\nc\r\n"), Some((1, 0)));
        assert_eq!(count(b"a\r\nb", b"a\nb\r\n"), Some((0, 0)));
        assert_eq!(count(b"a\n", b"a\n"), Some((0, 0)));
        assert_eq!(count("\u{feff}a".as_bytes(), b"a"), Some((0, 0)));
        // The blank line between two changes is drawn with them.
        assert_eq!(count(b"a\n\nb\n", b"A\n\nB\nC\n"), Some((4, 3)));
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
