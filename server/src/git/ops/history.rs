//! Reading the commits of a branch.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;

use super::{
    ChangeKind, ChangedFile, EDITED_BY_TRAILER, FORK_SEARCH, SETTLED_TRAILER, entry_at, file_entry,
    list_files,
};

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct HistoryEntry {
    pub commit: String,
    pub author: String,
    /// Seconds since the Unix epoch.
    #[ts(type = "number")]
    pub time: i64,
    /// The first line of the message.
    pub summary: String,
    /// Set if this commit settled a conflict (in the file asked about, if one was).
    pub resolved: Option<ResolvedConflict>,
}

/// A conflict settled by a commit. Either original can be read at its commit
/// and restored from it.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ResolvedConflict {
    /// The commit holding the session's side, as it was before settling.
    pub ours: String,
    /// The commit holding the default branch's side.
    pub theirs: String,
    /// The files it settled.
    pub paths: Vec<String>,
    /// Who edited those files in the session.
    pub ours_by: Vec<String>,
    /// Who committed the default branch's side: the authors of its commits to
    /// those files since the session's side started.
    pub theirs_by: Vec<String>,
}

/// The conflict `commit` settled, if it is one of the editor's merges; only
/// in `path`, if one is given.
fn resolved_conflict(
    repo: &Repository,
    commit: &git2::Commit,
    path: Option<&str>,
) -> Option<ResolvedConflict> {
    if commit.parent_count() != 2 {
        return None;
    }
    let mut paths: Vec<String> = Vec::new();
    let mut ours_by: Vec<String> = Vec::new();
    let mut wanted = false;
    for line in commit.message().ok()?.lines() {
        if let Some(settled) = line.strip_prefix(SETTLED_TRAILER) {
            wanted = path.is_none_or(|path| path == settled);
            if wanted {
                paths.push(settled.to_owned());
            }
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

    // The branch's commits to these files since the session's side started.
    let (theirs, ours) = (commit.parent(0).ok()?, commit.parent(1).ok()?);
    let fork = repo.merge_base(theirs.id(), ours.id()).ok()?;
    // The branch still has a file under the name the session renamed it from.
    let renamed = commit_changes_of(repo, &ours).unwrap_or_default();
    let before: Vec<&String> = paths
        .iter()
        .map(|path| {
            let file = renamed.iter().find(|f| f.path == *path);
            file.and_then(|f| f.from.as_ref()).unwrap_or(path)
        })
        .collect();
    let versions = |commit: &git2::Commit| -> Vec<Option<Oid>> {
        let tree = commit.tree().ok();
        before
            .iter()
            .map(|path| Some(tree.as_ref()?.get_path(Path::new(path)).ok()?.id()))
            .collect()
    };
    let mut theirs_by: Vec<String> = Vec::new();
    let mut at = theirs.clone();
    for _ in 0..FORK_SEARCH {
        if at.id() == fork {
            break;
        }
        let Ok(parent) = at.parent(0) else { break };
        if versions(&at) != versions(&parent) {
            let name = at.author().name().unwrap_or("Unknown").to_owned();
            if !theirs_by.contains(&name) {
                theirs_by.push(name);
            }
        }
        at = parent;
    }
    Some(ResolvedConflict {
        ours: ours.id().to_string(),
        theirs: theirs.id().to_string(),
        paths,
        ours_by,
        theirs_by,
    })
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
    pub resolved: Option<ResolvedConflict>,
}

/// Which commits `log` keeps.
#[derive(Debug, Default)]
pub struct LogFilter {
    /// Only commits that changed this file, followed back through renames.
    pub path: Option<String>,
    /// Only commits that changed something in this folder.
    pub folder: Option<String>,
    /// Only commits by an author with one of these (lowercase) email addresses or this name.
    pub emails: Option<Vec<String>>,
    pub author: Option<String>,
}

/// The files each commit changed, kept once worked out: comparing thousands of
/// commits takes seconds, and a commit never changes.
#[derive(Default)]
pub struct ChangesCache {
    files: Mutex<HashMap<Oid, Arc<[ChangedFile]>>>,
    lines: Mutex<HashMap<Oid, LineCounts>>,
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
            let from = file.from.as_ref().unwrap_or(&file.path);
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
        let id = commit.id();
        self.lines.lock().unwrap().insert(id, lines.clone());
        Ok(lines)
    }
}

/// `None` unless both are text.
fn count_lines(mut before: Vec<u8>, mut after: Vec<u8>) -> Result<Option<LineCount>> {
    for content in [&mut before, &mut after] {
        if content.contains(&0) || std::str::from_utf8(content).is_err() {
            return Ok(None);
        }
        // A last line without a line break is the same line as one with it.
        if content.last().is_some_and(|last| *last != b'\n') {
            content.push(b'\n');
        }
    }
    let patch = git2::Patch::from_buffers(&before, None, &after, None, None)?;
    let (_, added, removed) = patch.line_stats()?;
    Ok(Some(LineCount { added, removed }))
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
                .into_iter()
                .find(|file| file.path == name)
                .and_then(|file| file.from)
            else {
                return Ok(None);
            };
            name = from;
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
            .find(|file| file.from.as_deref() == Some(&*name))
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
        let (path, kind, from) = match delta.status() {
            git2::Delta::Added => (name(delta.new_file()), ChangeKind::Added, None),
            git2::Delta::Deleted => (name(delta.old_file()), ChangeKind::Deleted, None),
            git2::Delta::Renamed => (
                name(delta.new_file()),
                ChangeKind::Renamed,
                name(delta.old_file()),
            ),
            _ => (name(delta.new_file()), ChangeKind::Modified, None),
        };
        if let Some(path) = path {
            files.push(ChangedFile { path, kind, from });
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn log_commit(
    repo: &Repository,
    changes: &ChangesCache,
    commit: &git2::Commit,
    path: Option<&str>,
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
        resolved: resolved_conflict(repo, commit, path),
    })
}

/// One commit of the branch's history with what it changed.
pub fn commit_details(repo: &Repository, commit: Oid) -> Result<LogCommit> {
    log_commit(
        repo,
        &ChangesCache::default(),
        &repo.find_commit(commit)?,
        None,
    )
}

/// The branch's commits leading up to `from` that pass `filter`, newest
/// first, looking at no more than `limit` commits. Ones that didn't touch the
/// file or folder asked about are cheap to pass over, so they don't count.
/// Also returns every name the file asked about has had.
pub fn log(
    repo: &Repository,
    changes: &ChangesCache,
    from: Oid,
    filter: &LogFilter,
    limit: usize,
) -> Result<(Vec<LogCommit>, Vec<String>)> {
    let mut following = filter.path.clone();
    let mut names: Vec<String> = following.iter().cloned().collect();
    let folder = filter.folder.as_ref().map(|folder| format!("{folder}/"));
    let mut commits = Vec::new();
    let mut next = Some(repo.find_commit(from)?);
    let mut seen = 0;
    while let Some(commit) = next {
        if seen == limit {
            break;
        }
        next = commit.parent(0).ok();
        if let Some(path) = following.as_deref().or(filter.folder.as_deref()) {
            let before = next.as_ref().map(|parent| parent.tree()).transpose()?;
            let before = before.and_then(|tree| entry_at(&tree, path));
            let untouched = entry_at(&commit.tree()?, path) == before;
            if untouched && resolved_conflict(repo, &commit, following.as_deref()).is_none() {
                continue;
            }
        }
        seen += 1;
        let entry = log_commit(repo, changes, &commit, following.as_deref())?;

        let mut keep = true;
        if let Some(path) = &following {
            let touched = entry.files.iter().find(|f| f.path == *path);
            let renamed_away = entry.files.iter().any(|f| f.from.as_ref() == Some(path));
            keep = touched.is_some() || renamed_away || entry.resolved.is_some();
            // Before this commit the file had another name.
            if let Some(from) = touched.and_then(|f| f.from.clone()) {
                names.push(from.clone());
                following = Some(from);
            }
        }
        if let Some(folder) = &folder {
            let inside = |path: &str| path.starts_with(folder.as_str());
            keep &= entry
                .files
                .iter()
                .any(|f| inside(&f.path) || f.from.as_deref().is_some_and(inside));
        }
        if filter.emails.is_some() || filter.author.is_some() {
            let by_email = filter
                .emails
                .as_ref()
                .is_some_and(|emails| emails.contains(&entry.email.to_lowercase()));
            let by_name = filter.author.as_ref() == Some(&entry.author);
            keep &= by_email || by_name;
        }
        if keep {
            commits.push(entry);
        }
    }
    Ok((commits, names))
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
            log.push(log_commit(repo, changes, &commit, None)?);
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
            paths.extend(file.from.clone());
        }
    }
    Ok(paths)
}

/// The commits leading up to `from`, newest first; with `path`, only those
/// that changed that file. Follows first parents, so a merge counts once.
pub fn history(
    repo: &Repository,
    from: Oid,
    path: Option<&str>,
    limit: usize,
) -> Result<Vec<HistoryEntry>> {
    let blob_at = |commit: &git2::Commit| -> Option<Oid> {
        let entry = commit.tree().ok()?.get_path(Path::new(path?)).ok()?;
        Some(entry.id())
    };
    let mut entries = Vec::new();
    let mut next = Some(repo.find_commit(from)?);
    while let Some(commit) = next {
        if entries.len() >= limit {
            break;
        }
        let parent = commit.parent(0).ok();
        // A settled conflict is part of the file's history even if the file
        // came out as the branch already had it.
        let resolved = resolved_conflict(repo, &commit, path);
        let changed = path.is_none()
            || resolved.is_some()
            || blob_at(&commit) != parent.as_ref().and_then(blob_at);
        if changed {
            let author = commit.author();
            entries.push(HistoryEntry {
                commit: commit.id().to_string(),
                author: author.name().unwrap_or("Unknown").to_owned(),
                time: commit.time().seconds(),
                summary: commit
                    .summary()
                    .ok()
                    .flatten()
                    .unwrap_or_default()
                    .to_owned(),
                resolved,
            });
        }
        next = parent;
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::super::{
        tests::{author, fixture, put, start_session},
        *,
    };
    use super::*;

    #[test]
    fn history_of_a_file_lists_only_commits_that_changed_it() {
        let (_dir, _remote, repo) = fixture();
        let main = "refs/heads/main";
        commit_changes(
            &repo,
            main,
            &[put("main.typ", "= Two\n")],
            &author(),
            "Edit main\n\nBody",
        )
        .unwrap();
        commit_changes(
            &repo,
            main,
            &[put("lib/util.typ", "#let x = 3\n")],
            &author(),
            "Edit util",
        )
        .unwrap();
        let head = branch_head(&repo, "main").unwrap();

        let summaries = |path| -> Vec<String> {
            history(&repo, head, path, 50)
                .unwrap()
                .into_iter()
                .map(|e| e.summary)
                .collect()
        };
        assert_eq!(summaries(None), ["Edit util", "Edit main", "Initial"]);
        assert_eq!(summaries(Some("main.typ")), ["Edit main", "Initial"]);
        assert_eq!(summaries(Some("lib/util.typ")), ["Edit util", "Initial"]);
        assert!(summaries(Some("missing.typ")).is_empty());
        assert_eq!(history(&repo, head, None, 2).unwrap().len(), 2);
    }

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
        assert_eq!(count(b"a\n", b"a\n"), Some((0, 0)));
        assert_eq!(count(b"a\n", b"\xff\xfe"), None);
        assert_eq!(count(b"a\0", b"a\n"), None);
    }

    #[test]
    fn commits_elsewhere_dont_use_up_the_look_back_of_a_files_history() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        for content in ["one", "two", "three"] {
            let change = [put("main.typ", content)];
            commit_changes(&repo, &session, &change, &author(), "Elsewhere").unwrap();
        }
        let head = ref_head(&repo, &session).unwrap();
        let summaries = |filter: LogFilter| -> Vec<String> {
            let (commits, _) = log(&repo, &ChangesCache::default(), head, &filter, 1).unwrap();
            commits.into_iter().map(|commit| commit.summary).collect()
        };
        assert_eq!(summaries(LogFilter::default()), ["Elsewhere"]);
        let path = Some("lib/util.typ".to_owned());
        assert_eq!(
            summaries(LogFilter {
                path,
                ..Default::default()
            }),
            ["Initial"]
        );
        let folder = Some("lib".to_owned());
        assert_eq!(
            summaries(LogFilter {
                folder,
                ..Default::default()
            }),
            ["Initial"]
        );
    }
}
