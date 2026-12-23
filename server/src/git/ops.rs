//! Git operations on one bare repository. Blocking; run through `RepoHandle`.

mod history;
mod likeness;
mod onto;
mod open;
mod remote;
mod search;
mod uses;

pub use history::*;
pub use onto::{Document, Documents, name_after, then};
pub use open::*;
pub use remote::*;
pub use search::*;
pub use uses::*;

use std::collections::BTreeSet;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use git2::{
    FileMode, ObjectType, Oid, Repository, Signature, TreeWalkMode, TreeWalkResult,
    build::TreeUpdateBuilder,
};
use serde::{Deserialize, Serialize};

use super::parts::{Part, parts};
use likeness::{Likeness, files_in};
use onto::{Clash, clashes, is_inside};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct TreeEntry {
    pub path: String,
    /// The blob id, which changes exactly when the content does.
    pub blob: String,
    #[ts(type = "number")]
    pub size: u64,
}

pub enum Change {
    Put { path: String, content: Vec<u8> },
    Delete { path: String },
    Rename { from: String, to: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    /// Moved from `from`; it may have been edited as well.
    Renamed {
        from: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ChangedFile {
    pub path: String,
    #[serde(flatten)]
    pub kind: ChangeKind,
}

impl ChangedFile {
    /// Where a renamed file used to be.
    pub fn renamed_from(&self) -> Option<&str> {
        match &self.kind {
            ChangeKind::Renamed { from } => Some(from),
            ChangeKind::Added | ChangeKind::Modified | ChangeKind::Deleted => None,
        }
    }
}

/// The files that went to another name between `base` and `session`, as `(from, to)`,
/// told by what is in them (see `Likeness::moves`). Another file can have `from` now,
/// but not the same one edited: then `to` is a copy.
pub fn moves(repo: &Repository, base: Oid, session: Oid) -> Result<Vec<(String, String)>> {
    let old = files_in(repo, &tree_of(repo, base)?)?;
    let new = files_in(repo, &tree_of(repo, session)?)?;
    let all = old.keys().map(String::as_str).collect();
    let likeness = Likeness::new(repo);
    let mut moves = Vec::new();
    for (from, to) in likeness.moves(&old, &new, &all)? {
        let is_copy = match new.get(from) {
            Some(now) => {
                likeness.of(old[from], *now)? >= 0.5 && likeness.is_itself(&old, &new, from)?
            }
            None => false,
        };
        if !is_copy {
            moves.push((from.to_owned(), to.to_owned()));
        }
    }
    Ok(moves)
}

/// Those of them that are one change: no file is at `from` any more, and none was at `to`.
pub fn renames(repo: &Repository, base: Oid, session: Oid) -> Result<Vec<(String, String)>> {
    let (old, new) = (tree_of(repo, base)?, tree_of(repo, session)?);
    let is_free = |tree: &git2::Tree, path: &str| file_at(tree, path).is_none();
    let mut renames = moves(repo, base, session)?;
    renames.retain(|(from, to)| is_free(&new, from) && is_free(&old, to));
    Ok(renames)
}

/// `changed` with each renamed file as one change instead of a deleted file
/// and an added one.
pub fn with_renames(changed: Vec<ChangedFile>, renames: &[(String, String)]) -> Vec<ChangedFile> {
    changed
        .iter()
        .filter(|f| !renames.iter().any(|(from, _)| *from == f.path))
        .map(|f| match renames.iter().find(|(_, to)| *to == f.path) {
            Some((from, _)) => ChangedFile {
                path: f.path.clone(),
                kind: ChangeKind::Renamed { from: from.clone() },
            },
            None => f.clone(),
        })
        .collect()
}

/// `paths`, with the other side of every renamed file among them added, so
/// that half a rename is never committed or discarded.
pub fn with_both_sides(mut paths: Vec<String>, renames: &[(String, String)]) -> Vec<String> {
    for (from, to) in renames {
        match (paths.contains(from), paths.contains(to)) {
            (true, false) => paths.push(to.clone()),
            (false, true) => paths.push(from.clone()),
            _ => {}
        }
    }
    paths
}

/// `paths`, with everything that has to be committed along with them: the
/// other side of renamed files, and deletions that make room for a chosen file
/// (of a file named like a folder it is in, or of files in a folder that had
/// its name).
pub fn with_needed(
    mut paths: Vec<String>,
    changed: &[ChangedFile],
    renames: &[(String, String)],
) -> Vec<String> {
    let inside = |path: &str, folder: &str| {
        path.strip_prefix(folder)
            .is_some_and(|rest| rest.starts_with('/'))
    };
    loop {
        let before = paths.len();
        paths = with_both_sides(paths, renames);
        for file in changed {
            let makes_room = matches!(file.kind, ChangeKind::Deleted)
                && !paths.contains(&file.path)
                && changed.iter().any(|put| {
                    !matches!(put.kind, ChangeKind::Deleted)
                        && paths.contains(&put.path)
                        && (inside(&put.path, &file.path) || inside(&file.path, &put.path))
                });
            if makes_room {
                paths.push(file.path.clone());
            }
        }
        if paths.len() == before {
            return paths;
        }
    }
}

/// Who git says made a commit. Shown as `Name <email>`.
pub struct Author {
    name: String,
    email: String,
}

impl Author {
    /// People name themselves; what git can't hold in a name is left out.
    pub fn new(name: &str, email: &str) -> Self {
        Self {
            name: for_git(name).unwrap_or_else(|| "Unknown".into()),
            email: for_git(email).unwrap_or_else(|| "unknown@users.noreply.id.berkeley.mt".into()),
        }
    }
}

impl std::fmt::Display for Author {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} <{}>", self.name, self.email)
    }
}

/// `text` without what git refuses in names and emails: angle brackets and
/// line breaks anywhere, and punctuation or spaces at either end.
fn for_git(text: &str) -> Option<String> {
    let text: String = text
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>'))
        .collect();
    let text = text.trim_matches(|c: char| c.is_whitespace() || ".,:;\"\\'".contains(c));
    (!text.is_empty()).then(|| text.to_owned())
}

#[derive(Debug)]
pub enum Squash {
    /// The session holds nothing the default branch lacks.
    NothingToCommit,
    Committed(Oid),
    /// The default branch changed these files too; nothing was written.
    Conflicts(Vec<String>),
}

pub fn branch_head(repo: &Repository, branch: &str) -> Result<Oid> {
    repo.refname_to_id(&format!("refs/heads/{branch}"))
        .with_context(|| format!("branch {branch} not found"))
}

fn set_ref(repo: &Repository, name: &str, commit: Oid, log: &str) -> Result<()> {
    repo.reference(name, commit, true, log)?;
    Ok(())
}

fn delete_ref(repo: &Repository, name: &str) -> Result<()> {
    match repo.find_reference(name) {
        Ok(mut r) => Ok(r.delete()?),
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

fn tree_of(repo: &Repository, commit: Oid) -> Result<git2::Tree<'_>> {
    Ok(repo.find_commit(commit)?.tree()?)
}

/// Every file at `commit`, sorted by path.
pub fn list_files(repo: &Repository, commit: Oid) -> Result<Vec<TreeEntry>> {
    let tree = tree_of(repo, commit)?;
    let mut entries = Vec::new();
    tree.walk(TreeWalkMode::PreOrder, |dir, entry| {
        if entry.kind() == Some(ObjectType::Blob)
            && let Ok(name) = entry.name()
        {
            let size = repo
                .find_blob(entry.id())
                .map(|b| b.size() as u64)
                .unwrap_or(0);
            entries.push(TreeEntry {
                path: format!("{dir}{name}"),
                blob: entry.id().to_string(),
                size,
            });
        }
        TreeWalkResult::Ok
    })?;
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

/// The file's content at `commit`, or `None` if it isn't there.
pub fn read_file(repo: &Repository, commit: Oid, path: &str) -> Result<Option<Vec<u8>>> {
    let tree = tree_of(repo, commit)?;
    match tree.get_path(Path::new(path)) {
        Ok(entry) if entry.kind() == Some(ObjectType::Blob) => {
            Ok(Some(repo.find_blob(entry.id())?.content().to_vec()))
        }
        Ok(_) => Ok(None),
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The content of each file at `commit` whose path is `wanted`, sorted by path.
/// Doesn't read the others.
pub fn read_files(
    repo: &Repository,
    commit: Oid,
    wanted: impl Fn(&str) -> bool,
) -> Result<Vec<Vec<u8>>> {
    let tree = tree_of(repo, commit)?;
    let mut found = Vec::new();
    tree.walk(TreeWalkMode::PreOrder, |dir, entry| {
        if entry.kind() == Some(ObjectType::Blob)
            && let Ok(name) = entry.name()
        {
            let path = format!("{dir}{name}");
            if wanted(&path) {
                found.push((path, entry.id()));
            }
        }
        TreeWalkResult::Ok
    })?;
    found.sort();
    found
        .into_iter()
        .map(|(_, blob)| Ok(repo.find_blob(blob)?.content().to_vec()))
        .collect()
}

/// The open commit with `changes` made to its files.
pub fn change_files(
    repo: &Repository,
    open: Open,
    changes: &[Change],
    author: &Author,
) -> Result<Open> {
    let files = with_changes(repo, &tree_of(repo, open.id)?, changes)?;
    open.amended(repo, &files, author)
}

fn with_changes<'r>(
    repo: &'r Repository,
    base: &git2::Tree,
    changes: &[Change],
) -> Result<git2::Tree<'r>> {
    let mut update = TreeUpdateBuilder::new();
    for change in changes {
        match change {
            Change::Put { path, content } => {
                update.upsert(path, repo.blob(content)?, mode_for_content(base, path))?;
            }
            Change::Delete { path } => {
                base.get_path(Path::new(path))
                    .map_err(|_| anyhow!("{path} does not exist"))?;
                update.remove(path)?;
            }
            Change::Rename { from, to } => {
                let entry = base
                    .get_path(Path::new(from))
                    .map_err(|_| anyhow!("{from} does not exist"))?;
                if base.get_path(Path::new(to)).is_ok() {
                    bail!("{to} already exists");
                }
                if entry.kind() == Some(ObjectType::Tree) && to.starts_with(&format!("{from}/")) {
                    bail!("{from} can't be moved into itself");
                }
                update.remove(from)?;
                update.upsert(to, entry.id(), file_mode(&entry))?;
            }
        }
    }
    Ok(repo.find_tree(update.create_updated(repo, base)?)?)
}

/// A file as git holds it: its content's id, and its mode, which tells links
/// and executable files from plain ones.
pub type Entry = (Oid, i32);

/// The file `path` at `commit`; `None` if it isn't there or is a folder.
pub fn file_entry(repo: &Repository, commit: Oid, path: &str) -> Result<Option<Entry>> {
    Ok(file_at(&tree_of(repo, commit)?, path))
}

fn file_at(tree: &git2::Tree, path: &str) -> Option<Entry> {
    entry_at(tree, path).filter(|_| !is_folder(tree, path))
}

/// `content` as the file `path` at `commit`, still executable if that is.
pub fn content_entry(repo: &Repository, commit: Oid, path: &str, content: &[u8]) -> Result<Entry> {
    let mode = mode_for_content(&tree_of(repo, commit)?, path);
    Ok((repo.blob(content)?, mode.into()))
}

/// The mode for new content of `path`: still executable if the file there is.
fn mode_for_content(tree: &git2::Tree, path: &str) -> FileMode {
    match entry_at(tree, path) {
        Some((_, mode)) if mode == i32::from(FileMode::BlobExecutable) => FileMode::BlobExecutable,
        _ => FileMode::Blob,
    }
}

/// The files that putting a file at `path` would replace, with their content:
/// the one there now, those in a folder there, or one named like a folder that
/// `path` is in.
pub fn in_the_way(repo: &Repository, commit: Oid, path: &str) -> Result<Vec<(String, Vec<u8>)>> {
    let mut files = folder_files(repo, commit, path)?;
    for file in folders_of(path).chain([path]) {
        if let Some(content) = read_file(repo, commit, file)? {
            files.push((file.to_owned(), content));
        }
    }
    Ok(files)
}

/// The open commit with each file exactly what is given, or deleted. Files and
/// folders in the way go (see `in_the_way`).
pub fn put_back(
    repo: &Repository,
    open: Open,
    files: &[(String, Option<Entry>)],
    author: &Author,
) -> Result<Open> {
    let files = with_entries(repo, tree_of(repo, open.id)?, files)?;
    open.amended(repo, &files, author)
}

/// Copies the file `path` beside itself, under a name that is free, and returns
/// that name: `intro-copy.typ`, then `intro-copy-2.typ`. `None` if there is no
/// such file. No spaces in it, as path completions can't read those.
pub fn duplicate_file(
    repo: &Repository,
    open: Open,
    path: &str,
    author: &Author,
) -> Result<Option<(String, Open)>> {
    let tree = tree_of(repo, open.id)?;
    let Some(entry) = file_at(&tree, path) else {
        return Ok(None);
    };
    let name_at = path.rfind('/').map_or(0, |slash| slash + 1);
    let (stem, ending) = match path[name_at..].rfind('.') {
        Some(dot) if dot > 0 => path.split_at(name_at + dot),
        _ => (path, ""),
    };
    let mut copy = format!("{stem}-copy{ending}");
    let mut n = 2;
    while entry_at(&tree, &copy).is_some() {
        copy = format!("{stem}-copy-{n}{ending}");
        n += 1;
    }
    let open = put_back(repo, open, &[(copy.clone(), Some(entry))], author)?;
    Ok(Some((copy, open)))
}

/// The files in the folder `path` at `commit`, with their content; none if
/// `path` isn't a folder there.
pub fn folder_files(repo: &Repository, commit: Oid, path: &str) -> Result<Vec<(String, Vec<u8>)>> {
    let tree = tree_of(repo, commit)?;
    if !is_folder(&tree, path) {
        return Ok(Vec::new());
    }
    let inside = format!("{path}/");
    let mut files = Vec::new();
    for file in list_files(repo, commit)? {
        if file.path.starts_with(&inside)
            && let Some(content) = read_file(repo, commit, &file.path)?
        {
            files.push((file.path, content));
        }
    }
    Ok(files)
}

/// Identifies the content of `path` at `commit`; `None` if it isn't there.
/// The file mode of `path` at `commit`; a plain file's if there is nothing.
pub fn mode_at(repo: &Repository, commit: Oid, path: &str) -> Result<i32> {
    let entry = entry_at(&tree_of(repo, commit)?, path);
    Ok(entry.map_or(FileMode::Blob.into(), |(_, mode)| mode))
}

/// Lines of a text, counted from 0.
type LineRange = std::ops::Range<usize>;

/// The lines of `old` that differ and those of `new` in their place, from top
/// to bottom. Neighbouring lines that were each replaced by
/// one are separate, so that one of them can be taken without the other.
pub fn changed_lines(old: &[u8], new: &[u8]) -> Result<Vec<(LineRange, LineRange)>> {
    let mut changed = Vec::new();
    for (old, new) in line_hunks(old, new)? {
        if old.len() == new.len() {
            changed.extend(old.zip(new).map(|(old, new)| (old..old + 1, new..new + 1)));
        } else {
            changed.push((old, new));
        }
    }
    Ok(changed)
}

/// The same, with neighbouring lines together.
fn line_hunks(old: &[u8], new: &[u8]) -> Result<Vec<(LineRange, LineRange)>> {
    let mut options = git2::DiffOptions::new();
    options.context_lines(0).interhunk_lines(0).force_text(true);
    let patch = git2::Patch::from_buffers(old, None, new, None, Some(&mut options))?;
    // Hunks count lines from 1, and an empty side is given as the line before it.
    let range = |start: u32, count: u32| {
        let start = start as usize - usize::from(count > 0);
        start..start + count as usize
    };
    (0..patch.num_hunks())
        .map(|index| {
            let (hunk, _) = patch.hunk(index)?;
            Ok((
                range(hunk.old_start(), hunk.old_lines()),
                range(hunk.new_start(), hunk.new_lines()),
            ))
        })
        .collect()
}

/// The text's lines, each with its line ending.
fn lines(text: &[u8]) -> Vec<&[u8]> {
    text.split_inclusive(|byte| *byte == b'\n').collect()
}

/// What the session changed relative to `base`.
pub fn changed_files(repo: &Repository, base: Oid, session: Oid) -> Result<Vec<ChangedFile>> {
    let old = tree_of(repo, base)?;
    let new = tree_of(repo, session)?;
    let diff = repo.diff_tree_to_tree(Some(&old), Some(&new), None)?;
    let mut files = Vec::new();
    for delta in diff.deltas() {
        let (file, kind) = match delta.status() {
            git2::Delta::Added => (delta.new_file(), ChangeKind::Added),
            git2::Delta::Deleted => (delta.old_file(), ChangeKind::Deleted),
            _ => (delta.new_file(), ChangeKind::Modified),
        };
        if let Some(path) = file.path().and_then(Path::to_str) {
            files.push(ChangedFile {
                path: path.to_owned(),
                kind,
            });
        }
    }
    Ok(files)
}

/// `changes` between `base` and `session` as a git patch for a model to read,
/// at most about `max_bytes` of it, shared evenly by the files.
pub fn describe_changes(
    repo: &Repository,
    base: Oid,
    session: Oid,
    changes: &[ChangedFile],
    max_bytes: usize,
) -> Result<String> {
    let share = max_bytes / changes.len().max(1);
    let mut text = String::new();
    for change in changes {
        let path = &change.path;
        let from = change.renamed_from().unwrap_or(path);
        let (old_name, new_name) = (format!("a/{from}"), format!("b/{path}"));
        let mut file = format!("diff --git {old_name} {new_name}\n");
        let (old_name, new_name) = match &change.kind {
            ChangeKind::Added => {
                file.push_str("new file mode 100644\n");
                ("/dev/null", new_name.as_str())
            }
            ChangeKind::Deleted => {
                file.push_str("deleted file mode 100644\n");
                (old_name.as_str(), "/dev/null")
            }
            ChangeKind::Renamed { from } => {
                file.push_str(&format!("rename from {from}\nrename to {path}\n"));
                (old_name.as_str(), new_name.as_str())
            }
            ChangeKind::Modified => (old_name.as_str(), new_name.as_str()),
        };
        let old = read_file(repo, base, from)?.unwrap_or_default();
        let new = read_file(repo, session, path)?.unwrap_or_default();
        let mut patch = git2::Patch::from_buffers(&old, None, &new, None, None)?;
        let patch = patch.to_buf()?;
        let patch = String::from_utf8_lossy(&patch);
        if let Some(hunks) = patch.find("\n@@") {
            file.push_str(&format!("--- {old_name}\n+++ {new_name}\n"));
            file.push_str(&patch[hunks + 1..]);
        } else if old != new {
            file.push_str(&format!("Binary files {old_name} and {new_name} differ\n"));
        }
        if file.len() > share {
            file.truncate(file.floor_char_boundary(share));
            file.push_str("\n[cut short]\n");
        }
        if text.len() + file.len() > max_bytes * 2 {
            text.push_str("[more files]\n");
            break;
        }
        text.push_str(&file);
    }
    Ok(text)
}

/// A conflict that was settled in the session before committing.
#[derive(Debug, Clone)]
pub struct Settled {
    pub path: String,
    /// The session's version before it was settled; `None` if it had deleted the file.
    pub ours: Option<Vec<u8>>,
    /// The file mode of `ours`.
    pub ours_mode: i32,
    /// The default branch's commit that it was in conflict with, if known.
    pub main: Option<Oid>,
    /// What that has the file as; `None` if it had deleted it.
    pub main_path: Option<String>,
    /// The names of those who edited it in the session.
    pub edited_by: Vec<String>,
}

/// `message` with these `Key: value` lines added to its trailers. Git reads
/// trailers only from the last paragraph, so they join the ones already there.
pub fn with_trailers(message: &str, trailers: &[String]) -> String {
    let message = message.trim_end();
    if trailers.is_empty() {
        return message.to_owned();
    }
    let is_trailer = |line: &str| {
        line.split_once(": ").is_some_and(|(key, _)| {
            !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
    };
    let ends_in_trailers = message
        .rsplit_once("\n\n")
        .is_some_and(|(_, last)| last.lines().all(is_trailer));
    let gap = if ends_in_trailers { "\n" } else { "\n\n" };
    format!("{message}{gap}{}", trailers.join("\n"))
}

/// Marks a merge commit as settling a conflict in a file: `Settled-conflict: <path>`.
const SETTLED_TRAILER: &str = "Settled-conflict: ";
/// Follows it if the default branch calls that file something else.
const MAIN_PATH_TRAILER: &str = "Default-branch-path: ";
/// Follows it: who edited that file in the session, separated by `; `.
const EDITED_BY_TRAILER: &str = "Session-side-by: ";

/// Puts `tree`, the default branch's commit `main` with the chosen changes, on
/// top of that as one commit, for `push` to move the branch to.
///
/// If conflicts were `settled` on the way, two commits are written instead,
/// so that a wrong choice can be seen and undone from the history: the
/// session's side as it was before settling, on top of the commit it was in
/// conflict with, and a merge of that with the branch holding the settled result.
pub fn squash(
    repo: &Repository,
    main: Oid,
    tree: &git2::Tree,
    author: &Author,
    message: &str,
    settled: &[Settled],
) -> Result<Squash> {
    let head = repo.find_commit(main)?;
    let author = signature(author)?;
    let committer = editor_signature()?;
    if settled.is_empty() {
        if tree.id() == head.tree_id() {
            // The branch already has exactly these changes.
            return Ok(Squash::NothingToCommit);
        }
        let commit = repo.commit(None, &author, &committer, message, tree, &[&head])?;
        return Ok(Squash::Committed(commit));
    }

    // The session's side: the files being committed as the session had them,
    // the settled ones from before they were settled.
    let mut fork = main;
    for on in settled.iter().filter_map(|file| file.main) {
        // The oldest, if they differ. One that a force push took off the branch
        // isn't put back.
        if repo.graph_descendant_of(fork, on)? {
            fork = on;
        }
    }
    let fork = repo.find_commit(fork)?;
    let fork_tree = fork.tree()?;
    let mut files: Vec<(String, Option<Entry>)> = Vec::new();
    let diff = repo.diff_tree_to_tree(Some(&head.tree()?), Some(tree), None)?;
    for delta in diff.deltas() {
        let path = delta.new_file().path().and_then(Path::to_str);
        if let Some(path) = path
            && !settled.iter().any(|s| s.path == path)
        {
            files.push((path.to_owned(), file_at(tree, path)));
        }
    }
    // The settled ones go last: where one was a file and is now a folder the
    // session has since edited in, the file is what the session's side had.
    for file in settled {
        let entry = match &file.ours {
            Some(content) => Some((repo.blob(content)?, file.ours_mode)),
            // No file, but it can be a folder the session kept.
            None => entry_at(tree, &file.path).filter(|_| is_folder(tree, &file.path)),
        };
        files.push((file.path.clone(), entry));
    }
    let ours_tree = with_entries(repo, fork_tree, &files)?;
    let summary = message.lines().next().unwrap_or_default();
    let ours_commit = repo.commit(
        None,
        &author,
        &committer,
        &format!("Before settling conflicts: {summary}"),
        &ours_tree,
        &[&fork],
    )?;

    let head_tree = head.tree()?;
    let trailers: Vec<String> = settled
        .iter()
        .map(|file| {
            let names = file.edited_by.join("; ");
            let main_path = file.main_path.as_ref();
            // It can have been renamed there again since.
            let main_path = main_path
                .filter(|path| **path != file.path && entry_at(&head_tree, path).is_some());
            let main_path =
                main_path.map_or(String::new(), |path| format!("{MAIN_PATH_TRAILER}{path}\n"));
            format!(
                "{SETTLED_TRAILER}{}\n{main_path}{EDITED_BY_TRAILER}{names}",
                file.path
            )
        })
        .collect();
    let commit = repo.commit(
        None,
        &author,
        &committer,
        &with_trailers(message, &trailers),
        tree,
        &[&head, &repo.find_commit(ours_commit)?],
    )?;
    Ok(Squash::Committed(commit))
}

/// A file that can't be merged at commit.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Conflict {
    pub path: String,
    /// What the default branch renamed the file to, if the session gave it another name.
    pub theirs_path: Option<String>,
    /// Identifies what the session has there, a deletion included, to send
    /// back when settling so that text typed since isn't overwritten.
    pub mine_version: String,
    /// The same for the default branch.
    pub theirs_version: String,
    #[serde(flatten)]
    #[ts(flatten)]
    pub between: Between,
}

/// How the two sides of a conflict can be settled.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Between {
    /// Both are text: the changes that really clash can be settled one by one
    /// and sent back as merged text.
    Texts {
        /// The file cut into what merges by itself and what is to be settled.
        parts: Vec<Part>,
    },
    /// They can't be put together, so it is one side or the other.
    Sides { mine: Side, theirs: Side },
}

/// What one side of a conflict has at its path.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Side {
    /// A text file, or a link, whose text is where it leads.
    Text {
        text: String,
    },
    /// A file that isn't text.
    Binary,
    /// Taking it takes the folder and drops the other side's file.
    Folder,
    Deleted,
}

/// The files that main changed as well, in a way that doesn't merge.
pub fn conflicts(repo: &Repository, open: Open) -> Result<Vec<Conflict>> {
    let trees = Trees::read(repo, open)?;
    let side = |tree: &git2::Tree, path: &str| -> Result<Side> {
        let Some((id, _)) = entry_at(tree, path) else {
            return Ok(Side::Deleted);
        };
        if is_folder(tree, path) {
            return Ok(Side::Folder);
        }
        let Ok(blob) = repo.find_blob(id) else {
            return Ok(Side::Binary);
        };
        Ok(match String::from_utf8(blob.content().to_vec()) {
            Ok(text) => Side::Text { text },
            Err(_) => Side::Binary,
        })
    };
    trees
        .clashes(repo)?
        .into_iter()
        .map(|clash| {
            let (mine_at, theirs_at) = (clash.ours(), clash.main());
            let mine = mine_at.map_or(Ok(Side::Deleted), |path| side(&trees.ours, path))?;
            let theirs = theirs_at.map_or(Ok(Side::Deleted), |path| side(&trees.main, path))?;
            let is_linked = mine_at.is_some_and(|path| is_link(&trees.ours, path))
                || theirs_at.is_some_and(|path| is_link(&trees.main, path));
            let theirs_path = theirs_path(&clash);
            let between = match (mine, theirs) {
                (Side::Text { text: mine }, Side::Text { text: theirs })
                    if !is_linked && !(theirs_path.is_some() && mine == theirs) =>
                {
                    let base = match &clash.base {
                        Some(path) => side(&trees.base, path)?,
                        None => Side::Deleted,
                    };
                    let base = match base {
                        Side::Text { text } => Some(text),
                        _ => None,
                    };
                    Between::Texts {
                        parts: parts(base.as_deref(), &mine, &theirs)?,
                    }
                }
                (mine, theirs) => Between::Sides { mine, theirs },
            };
            Ok(Conflict {
                between,
                mine_version: trees.mine_version(&clash),
                theirs_version: trees.theirs_version(&clash),
                path: clash.path().to_owned(),
                theirs_path: theirs_path.map(str::to_owned),
            })
        })
        .collect()
}

/// What the default branch renamed the file to, if the session gave it another name.
fn theirs_path(clash: &Clash) -> Option<&str> {
    let (ours, main) = (clash.ours()?, clash.main()?);
    (main != ours && clash.base.as_deref() != Some(main)).then_some(main)
}

/// The files of an open commit and the two it stands on.
struct Trees<'r> {
    main: git2::Tree<'r>,
    base: git2::Tree<'r>,
    ours: git2::Tree<'r>,
}

impl<'r> Trees<'r> {
    fn read(repo: &'r Repository, open: Open) -> Result<Self> {
        Ok(Self {
            main: tree_of(repo, open.main)?,
            base: tree_of(repo, open.base)?,
            ours: tree_of(repo, open.id)?,
        })
    }

    fn clashes(&self, repo: &Repository) -> Result<Vec<Clash>> {
        // Nothing clashes where the base is main, as it usually is.
        if self.base.id() == self.main.id() {
            return Ok(Vec::new());
        }
        let files = |tree| files_in(repo, tree);
        clashes(
            repo,
            &files(&self.base)?,
            &files(&self.main)?,
            &files(&self.ours)?,
        )
    }

    fn mine_version(&self, clash: &Clash) -> String {
        mine_version(clash.ours().and_then(|path| entry_at(&self.ours, path)))
    }

    fn theirs_version(&self, clash: &Clash) -> String {
        let version = theirs_version(clash.main().and_then(|path| entry_at(&self.main, path)));
        // Taking main's side takes its name, so another name is another choice.
        match theirs_path(clash) {
            Some(path) => format!("{version} {path}"),
            None => version,
        }
    }
}

/// What committing the changed files `paths`, or all of them, puts on the
/// default branch, and the paths of the conflicts that are in the way.
pub fn chosen<'r>(
    repo: &'r Repository,
    open: Open,
    paths: Option<&[String]>,
) -> Result<std::result::Result<git2::Tree<'r>, Vec<String>>> {
    let trees = Trees::read(repo, open)?;
    let touches = |path: &str| {
        let is_same = |p: &String| p == path || is_inside(p, path) || is_inside(path, p);
        paths.is_none_or(|paths| paths.iter().any(is_same))
    };
    let in_the_way: Vec<String> = trees
        .clashes(repo)?
        .into_iter()
        .filter(|clash| clash.paths().any(touches))
        .map(|clash| clash.path().to_owned())
        .collect();
    if !in_the_way.is_empty() {
        return Ok(Err(in_the_way));
    }
    // Where nothing clashes, the base has what main has.
    let changed: Vec<(String, Option<Entry>)> = changed_files(repo, open.base, open.id)?
        .into_iter()
        .filter(|file| paths.is_none_or(|paths| paths.contains(&file.path)))
        .map(|file| (file.path.clone(), file_at(&trees.ours, &file.path)))
        .collect();
    Ok(Ok(with_entries(repo, trees.main, &changed)?))
}

/// `tree` as a commit on top of `head` and on no branch.
pub fn unpublished(repo: &Repository, head: Oid, tree: &git2::Tree) -> Result<Oid> {
    let sig = editor_signature()?;
    let head = repo.find_commit(head)?;
    Ok(repo.commit(None, &sig, &sig, "Chosen files", tree, &[&head])?)
}

/// The open commit once the changed files `paths`, or all of them, are on the
/// default branch as the commit `committed`. What wasn't chosen stays.
pub fn after_commit(
    repo: &Repository,
    open: Open,
    paths: Option<&[String]>,
    committed: Oid,
    documents: &BTreeSet<String>,
) -> Result<(Open, Documents)> {
    let trees = Trees::read(repo, open)?;
    let taken: Vec<(String, Option<Entry>)> = changed_files(repo, open.base, open.id)?
        .into_iter()
        .filter(|file| paths.is_none_or(|paths| paths.contains(&file.path)))
        .map(|file| (file.path.clone(), file_at(&trees.ours, &file.path)))
        .collect();
    let base = with_entries(repo, trees.base, &taken)?;
    open.rebuilt(repo, committed, &base, &trees.ours, documents)
}

/// Undoes the changes to `paths`, given with both names of moved files.
pub fn discard(repo: &Repository, open: Open, paths: &[String], author: &Author) -> Result<Open> {
    let base = tree_of(repo, open.base)?;
    let before: Vec<(String, Option<Entry>)> = paths
        .iter()
        .map(|path| (path.clone(), file_at(&base, path)))
        .collect();
    put_back(repo, open, &before, author)
}

/// How a conflict is settled.
#[derive(Debug, Deserialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "keep", rename_all = "lowercase")]
pub enum Keep {
    /// The session's version replaces the default branch's.
    Mine,
    /// The session takes the default branch's version, dropping its own changes to the file.
    Theirs,
    /// Text put together from both.
    Merged { text: String },
}

pub enum Resolved {
    Done {
        /// The session's new one, with the settled version.
        open: Open,
        /// Our file's new name if it took main's.
        renamed: Documents,
        /// What main calls the file; `None` if it deleted it.
        main_path: Option<String>,
    },
    /// One of the two versions is no longer the one the choice was made looking at.
    Stale,
    /// One side deleted the file, or it is a link or not text, so there is nothing to merge into.
    NotText,
    /// The default branch has a folder where the session's file is.
    Folder,
}

/// The versions of a conflicting file a choice was made looking at.
#[derive(Clone, Copy)]
pub struct Seen<'a> {
    /// `mine_version` of `Conflict`.
    pub mine: &'a str,
    /// `theirs_version` of `Conflict`.
    pub theirs: &'a str,
}

/// Settles the conflict listed at `path`: main's side is what our files are
/// compared against then. Refused if either side isn't what was `seen`.
pub fn resolve(
    repo: &Repository,
    open: Open,
    path: &str,
    keep: Keep,
    seen: Seen,
) -> Result<Resolved> {
    let trees = Trees::read(repo, open)?;
    // Without a conflict there is nothing to settle: taking a side would drop
    // the other's changes that merge cleanly.
    let mut clashes = trees.clashes(repo)?.into_iter();
    let Some(clash) = clashes.find(|clash| clash.path() == path) else {
        return Ok(Resolved::Stale);
    };
    if seen.mine != trees.mine_version(&clash) || seen.theirs != trees.theirs_version(&clash) {
        return Ok(Resolved::Stale);
    }
    let (ours_at, main_at) = (clash.ours(), clash.main());
    let theirs = main_at.and_then(|path| entry_at(&trees.main, path));

    // Keeping a file where the default branch has a folder would delete
    // everything in that folder.
    if matches!(keep, Keep::Mine) && main_at.is_some_and(|path| is_folder(&trees.main, path)) {
        return Ok(Resolved::Folder);
    }

    let without = |path: Option<&str>| path.map(|path| (path.to_owned(), None));
    let mains = main_at.map(|path| (path.to_owned(), theirs));
    let base_files: Vec<_> = without(clash.base.as_deref())
        .into_iter()
        .chain(mains)
        .collect();
    let base = with_entries(repo, trees.base.clone(), &base_files)?;
    let mut renamed = Documents::new();
    let ours = match keep {
        Keep::Mine => trees.ours,
        Keep::Theirs => {
            // Main's name too if main also moved it; one only we gave it stays.
            let at = match (ours_at, main_at) {
                (Some(ours), Some(main)) if clash.base.as_deref() == Some(main) => Some(ours),
                _ => main_at,
            };
            if let (Some(from), Some(to)) = (ours_at, at)
                && from != to
            {
                renamed.insert(from.to_owned(), Document::MovedTo(to.to_owned()));
            }
            let put = at.map(|path| (path.to_owned(), theirs));
            let files: Vec<_> = without(ours_at).into_iter().chain(put).collect();
            with_entries(repo, trees.ours, &files)?
        }
        Keep::Merged { text } => {
            let is_text = |id: Oid| -> Result<bool> {
                Ok(std::str::from_utf8(repo.find_blob(id)?.content()).is_ok())
            };
            let (Some(ours_at), Some(main_at)) = (ours_at, main_at) else {
                return Ok(Resolved::NotText);
            };
            let (Some((mine, mode)), Some((theirs, their_mode))) = (
                plain_file(&trees.ours, ours_at),
                plain_file(&trees.main, main_at),
            ) else {
                return Ok(Resolved::NotText);
            };
            if !is_text(mine)? || !is_text(theirs)? {
                return Ok(Resolved::NotText);
            }
            // Whichever side changed whether it can run.
            let base = clash.base.as_deref();
            let was = base.and_then(|path| plain_file(&trees.base, path));
            let was = was.map_or(FileMode::Blob, |(_, mode)| mode);
            let mode = if mode == was { their_mode } else { mode };
            let merged = (repo.blob(text.as_bytes())?, mode.into());
            with_entry(repo, &trees.ours, ours_at, Some(merged))?
        }
    };
    let main = repo.find_commit(open.main)?;
    Ok(Resolved::Done {
        open: Open::on(repo, &main, &base, &ours)?,
        renamed,
        main_path: main_at.map(str::to_owned),
    })
}

/// The file `path` in `tree`; `None` if that is a folder or a link, or nothing.
fn plain_file(tree: &git2::Tree, path: &str) -> Option<(Oid, FileMode)> {
    let entry = tree.get_path(Path::new(path)).ok()?;
    let is_plain =
        entry.kind() == Some(ObjectType::Blob) && entry.filemode() != i32::from(FileMode::Link);
    is_plain.then(|| (entry.id(), file_mode(&entry)))
}

/// `tree` with `path` holding `entry` (an object id and its file mode), or
/// nothing. Whatever is in the way goes: a file where a folder of `path` has
/// to be, a folder where the file has to be. Folders left empty are dropped.
fn with_entry<'r>(
    repo: &'r Repository,
    tree: &git2::Tree,
    path: &str,
    entry: Option<Entry>,
) -> Result<git2::Tree<'r>> {
    fn set(
        repo: &Repository,
        tree: Option<&git2::Tree>,
        parts: &[&str],
        entry: Option<Entry>,
    ) -> Result<Option<Oid>> {
        let mut builder = repo.treebuilder(tree)?;
        let name = parts[0];
        let inside = if parts.len() == 1 {
            entry
        } else {
            let folder = builder
                .get(name)?
                .filter(|e| e.kind() == Some(ObjectType::Tree))
                .map(|e| e.id());
            if folder.is_none() && entry.is_none() {
                // Nothing of `path` is here to remove.
                return Ok(tree.map(|tree| tree.id()));
            }
            let folder = folder.map(|id| repo.find_tree(id)).transpose()?;
            set(repo, folder.as_ref(), &parts[1..], entry)?
                .map(|id| (id, i32::from(FileMode::Tree)))
        };
        match inside {
            Some((id, mode)) => {
                builder.insert(name, id, mode)?;
            }
            None if builder.get(name)?.is_some() => builder.remove(name)?,
            None => {}
        }
        Ok((!builder.is_empty()).then(|| builder.write()).transpose()?)
    }
    let parts: Vec<&str> = path.split('/').collect();
    let id = match set(repo, Some(tree), &parts, entry)? {
        Some(id) => id,
        None => repo.treebuilder(None)?.write()?,
    };
    Ok(repo.find_tree(id)?)
}

/// `with_entry` for each file.
fn with_entries<'r>(
    repo: &'r Repository,
    mut tree: git2::Tree<'r>,
    files: &[(String, Option<Entry>)],
) -> Result<git2::Tree<'r>> {
    // Deletions first, so that none takes away what was just put there: a path
    // without a file can have been a folder that others are put in.
    let (deleted, put): (Vec<_>, Vec<_>) = files.iter().partition(|(_, entry)| entry.is_none());
    for (path, entry) in deleted.into_iter().chain(put) {
        tree = with_entry(repo, &tree, path, *entry)?;
    }
    Ok(tree)
}

/// What `tree` has at `path`, as `with_entry` takes it.
fn entry_at(tree: &git2::Tree, path: &str) -> Option<Entry> {
    let entry = tree.get_path(Path::new(path)).ok()?;
    Some((entry.id(), entry.filemode()))
}

/// Identifies what the session has at a path. A file and a link can have the same content.
fn mine_version(entry: Option<Entry>) -> String {
    entry.map_or("deleted".to_owned(), |(id, mode)| format!("{id}-{mode:o}"))
}

/// The same for the default branch. A folder there is one version whatever is
/// in it: it is taken as it is by then, and taking it drops nothing of it.
fn theirs_version(entry: Option<Entry>) -> String {
    match entry {
        Some((_, mode)) if mode == i32::from(FileMode::Tree) => "folder".to_owned(),
        _ => mine_version(entry),
    }
}

fn is_link(tree: &git2::Tree, path: &str) -> bool {
    entry_at(tree, path).is_some_and(|(_, mode)| mode == i32::from(FileMode::Link))
}

fn is_folder(tree: &git2::Tree, path: &str) -> bool {
    let entry = tree.get_path(Path::new(path)).ok();
    entry.is_some_and(|entry| entry.kind() == Some(ObjectType::Tree))
}

/// Every folder `path` is in, outermost first.
fn folders_of(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').map(|(end, _)| &path[..end])
}

fn file_mode(entry: &git2::TreeEntry) -> FileMode {
    if entry.kind() == Some(ObjectType::Tree) {
        FileMode::Tree
    } else if entry.filemode() == i32::from(FileMode::BlobExecutable) {
        FileMode::BlobExecutable
    } else if entry.filemode() == i32::from(FileMode::Link) {
        FileMode::Link
    } else {
        FileMode::Blob
    }
}

fn editor_signature() -> Result<Signature<'static>> {
    Ok(Signature::now("BMT Typst", "typst@berkeley.mt")?)
}

fn signature(author: &Author) -> Result<Signature<'static>> {
    Ok(Signature::now(&author.name, &author.email)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn author() -> Author {
        Author::new("Ada", "ada@berkeley.mt")
    }

    #[test]
    fn any_name_makes_a_signature() {
        for (name, kept) in [
            ("Ada <3", "Ada 3"),
            ("Ada\nCo-authored-by: Eve", "AdaCo-authored-by: Eve"),
            ("a\0b", "ab"),
            ("...", "Unknown"),
            ("<>", "Unknown"),
            ("", "Unknown"),
            ("🦀", "🦀"),
        ] {
            let signature = signature(&Author::new(name, "ada@berkeley.mt")).unwrap();
            assert_eq!(signature.name().unwrap(), kept);
        }
        assert!(signature(&Author::new("Ada", "<>")).is_ok());
    }

    pub fn put(path: &str, content: &str) -> Change {
        Change::Put {
            path: path.into(),
            content: content.into(),
        }
    }

    /// A remote with one commit on `main`, and a clone of it as the editor keeps.
    pub fn fixture() -> (tempfile::TempDir, Repository, Repository) {
        let dir = tempfile::tempdir().unwrap();
        let remote = Repository::init_bare(dir.path().join("remote.git")).unwrap();
        {
            let sig = Signature::now("Init", "init@berkeley.mt").unwrap();
            let mut update = TreeUpdateBuilder::new();
            update
                .upsert(
                    "main.typ",
                    remote.blob(b"= Title\n").unwrap(),
                    FileMode::Blob,
                )
                .unwrap();
            update
                .upsert(
                    "lib/util.typ",
                    remote.blob(b"#let x = 1\n").unwrap(),
                    FileMode::Blob,
                )
                .unwrap();
            let empty = remote
                .find_tree(remote.treebuilder(None).unwrap().write().unwrap())
                .unwrap();
            let tree = remote
                .find_tree(update.create_updated(&remote, &empty).unwrap())
                .unwrap();
            remote
                .commit(Some("refs/heads/main"), &sig, &sig, "Initial", &tree, &[])
                .unwrap();
        }
        let url = format!("file://{}", dir.path().join("remote.git").display());
        let repo = open_or_clone(&dir.path().join("clone.git"), &url).unwrap();
        fetch(&repo, "main", &None).unwrap();
        (dir, remote, repo)
    }

    pub fn start_session(repo: &Repository) -> (Open, Oid) {
        let main = branch_head(repo, "main").unwrap();
        (Open::new(repo, main).unwrap(), main)
    }

    pub fn edit(repo: &Repository, open: Open, changes: &[Change]) -> Open {
        change_files(repo, open, changes, &author()).unwrap()
    }

    /// A commit to `main` by someone else.
    pub fn outside(repo: &Repository, changes: &[Change]) -> Oid {
        let parent = repo
            .find_commit(branch_head(repo, "main").unwrap())
            .unwrap();
        let tree = with_changes(repo, &parent.tree().unwrap(), changes).unwrap();
        let sig = signature(&author()).unwrap();
        let main = Some("refs/heads/main");
        repo.commit(main, &sig, &sig, "outside", &tree, &[&parent])
            .unwrap()
    }

    /// The open commit on what main has now.
    fn follow(repo: &Repository, open: Open) -> Open {
        let head = branch_head(repo, "main").unwrap();
        open.onto(repo, head, &BTreeSet::new()).unwrap().0
    }

    /// Commits everything the session changed, on what main has now.
    pub fn commit_all(repo: &Repository, open: Open, message: &str) -> Squash {
        let open = follow(repo, open);
        match chosen(repo, open, None).unwrap() {
            Ok(tree) => squash(repo, open.main, &tree, &author(), message, &[]).unwrap(),
            Err(paths) => Squash::Conflicts(paths),
        }
    }

    fn paths(repo: &Repository, commit: Oid) -> Vec<String> {
        list_files(repo, commit)
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .collect()
    }

    #[test]
    fn lists_and_reads_files() {
        let (_dir, _remote, repo) = fixture();
        let head = branch_head(&repo, "main").unwrap();
        assert_eq!(paths(&repo, head), ["lib/util.typ", "main.typ"]);
        assert_eq!(
            read_file(&repo, head, "lib/util.typ").unwrap().unwrap(),
            b"#let x = 1\n"
        );
        assert_eq!(read_file(&repo, head, "missing.typ").unwrap(), None);
        assert_eq!(read_file(&repo, head, "lib").unwrap(), None);
    }

    #[test]
    fn session_edits_stay_off_main_until_squashed() {
        let (_dir, remote, repo) = fixture();
        let (session, base) = start_session(&repo);

        let session = edit(&repo, session, &[put("main.typ", "= New\n")]);
        let session = edit(&repo, session, &[put("a/b/new.typ", "hi")]);
        let tip = session.id;
        assert_eq!(branch_head(&repo, "main").unwrap(), base);
        assert_eq!(
            changed_files(&repo, base, tip).unwrap(),
            [
                ChangedFile {
                    path: "a/b/new.typ".into(),
                    kind: ChangeKind::Added,
                },
                ChangedFile {
                    path: "main.typ".into(),
                    kind: ChangeKind::Modified,
                },
            ]
        );

        let Squash::Committed(commit) = commit_all(&repo, session, "Edit title") else {
            panic!("expected a commit");
        };
        push(&repo, "main", commit, &None).unwrap();
        assert_eq!(branch_head(&repo, "main").unwrap(), commit);

        // One commit on the remote's main, authored by the person.
        let pushed = remote
            .find_commit(remote.refname_to_id("refs/heads/main").unwrap())
            .unwrap();
        assert_eq!(pushed.id(), commit);
        assert_eq!(pushed.parent_id(0).unwrap(), base);
        assert_eq!(pushed.author().name().unwrap(), "Ada");
        assert_eq!(pushed.message().unwrap(), "Edit title");
        assert_eq!(
            read_file(&repo, commit, "main.typ").unwrap().unwrap(),
            b"= New\n"
        );
    }

    #[test]
    fn rename_and_delete() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let changes = [
            Change::Rename {
                from: "lib".into(),
                to: "shared".into(),
            },
            Change::Delete {
                path: "main.typ".into(),
            },
        ];
        let tip = edit(&repo, session, &changes).id;
        assert_eq!(paths(&repo, tip), ["shared/util.typ"]);

        let missing = [Change::Delete {
            path: "nope.typ".into(),
        }];
        assert!(change_files(&repo, session, &missing, &author()).is_err());
        let clash = [Change::Rename {
            from: "shared/util.typ".into(),
            to: "shared".into(),
        }];
        assert!(change_files(&repo, session, &clash, &author()).is_err());
    }

    #[test]
    fn squash_keeps_outside_changes_to_other_files() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        // Someone else pushes a change to another file.
        outside(&repo, &[put("lib/util.typ", "#let x = 2\n")]);

        let Squash::Committed(commit) = commit_all(&repo, session, "Mine") else {
            panic!("expected a commit");
        };
        assert_eq!(
            read_file(&repo, commit, "main.typ").unwrap().unwrap(),
            b"= Mine\n"
        );
        assert_eq!(
            read_file(&repo, commit, "lib/util.typ").unwrap().unwrap(),
            b"#let x = 2\n"
        );
    }

    /// Main puts something that isn't that file where a renamed file was, or
    /// where it moved to: nothing of main's moves along with the rename.
    #[test]
    fn a_rename_does_not_carry_along_what_main_put_in_its_place() {
        // Renames `main.typ` to `to`, has main put `at` in place of `main.typ`
        // or next to it, and commits.
        let commit = |to: &str, removes: bool, at: &str, mode: FileMode| {
            let (dir, _remote, repo) = fixture();
            let (session, base) = start_session(&repo);
            let rename = Change::Rename {
                from: "main.typ".into(),
                to: to.into(),
            };
            let session = edit(&repo, session, &[rename]);

            let sig = editor_signature().unwrap();
            let parent = repo.find_commit(base).unwrap();
            let mut tree = parent.tree().unwrap();
            if removes {
                let mut update = TreeUpdateBuilder::new();
                update.remove("main.typ").unwrap();
                tree = repo
                    .find_tree(update.create_updated(&repo, &tree).unwrap())
                    .unwrap();
            }
            let mut update = TreeUpdateBuilder::new();
            let blob = repo.blob(b"lib/util.typ").unwrap();
            update.upsert(at, blob, mode).unwrap();
            tree = repo
                .find_tree(update.create_updated(&repo, &tree).unwrap())
                .unwrap();
            let main = Some("refs/heads/main");
            repo.commit(main, &sig, &sig, "Outside", &tree, &[&parent])
                .unwrap();

            let listed: Vec<String> = conflicts(&repo, follow(&repo, session))
                .unwrap()
                .into_iter()
                .map(|conflict| conflict.path)
                .collect();
            let done = commit_all(&repo, session, "Move");
            let files = match done {
                Squash::Committed(commit) => Some(paths(&repo, commit)),
                _ => None,
            };
            drop((parent, tree));
            drop(dir);
            (listed, files)
        };

        // A folder or a link put there is a conflict with nothing on the session's side.
        let (listed, files) = commit("final.typ", true, "main.typ/chapter.typ", FileMode::Blob);
        assert_eq!((listed, files), (vec!["main.typ".to_owned()], None));
        let (listed, files) = commit("final.typ", false, "main.typ", FileMode::Link);
        assert_eq!((listed, files), (vec!["main.typ".to_owned()], None));
        // If main only deleted the old one, nothing is on main's side.
        let (listed, files) = commit("final.typ", true, "other.typ", FileMode::Blob);
        assert_eq!((listed, files), (vec!["final.typ".to_owned()], None));
        // A file named like the folder it moved to is a conflict, not an error.
        let (listed, files) = commit("notes/main.typ", false, "notes", FileMode::Blob);
        assert_eq!((listed, files), (vec!["notes".to_owned()], None));
    }

    #[test]
    fn a_duplicate_is_the_same_kind_of_file_under_a_free_name() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let link = (repo.blob(b"main.typ").unwrap(), FileMode::Link.into());
        let script = (repo.blob(b"make").unwrap(), FileMode::BlobExecutable.into());
        let files = [
            ("a.b/link.typ".to_owned(), Some(link)),
            ("a.b/run".to_owned(), Some(script)),
            ("a.b/run-copy/inside.typ".to_owned(), Some(link)),
            (".hidden".to_owned(), Some(link)),
        ];
        let mut open = put_back(&repo, session, &files, &author()).unwrap();

        let duplicate =
            |open: Open, path: &str| duplicate_file(&repo, open, path, &author()).unwrap();
        for (path, copy, same) in [
            ("a.b/link.typ", "a.b/link-copy.typ", link),
            ("a.b/link.typ", "a.b/link-copy-2.typ", link),
            ("a.b/run", "a.b/run-copy-2", script),
            (".hidden", ".hidden-copy", link),
        ] {
            let (name, with_copy) = duplicate(open, path).unwrap();
            assert_eq!(name, copy);
            assert_eq!(file_entry(&repo, with_copy.id, copy).unwrap(), Some(same));
            open = with_copy;
        }
        assert_eq!(duplicate(open, "a.b"), None);
        assert_eq!(duplicate(open, "missing.typ"), None);
    }

    #[test]
    fn squash_reports_conflicts_and_writes_nothing() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        let theirs = outside(&repo, &[put("main.typ", "= Theirs\n")]);

        let Squash::Conflicts(paths) = commit_all(&repo, session, "Mine") else {
            panic!("expected conflicts");
        };
        assert_eq!(paths, ["main.typ"]);
        assert_eq!(branch_head(&repo, "main").unwrap(), theirs);
    }

    #[test]
    fn squash_with_no_changes_commits_nothing() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        assert!(matches!(
            commit_all(&repo, session, "Nothing"),
            Squash::NothingToCommit
        ));
    }

    fn read(repo: &Repository, commit: Oid, path: &str) -> Option<String> {
        read_file(repo, commit, path)
            .unwrap()
            .map(|b| String::from_utf8(b).unwrap())
    }

    #[test]
    fn follow_updates_untouched_files_and_keeps_the_sessions_changes() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        let changes = [
            put("lib/util.typ", "#let x = 2\n"),
            put("new.typ", "outside"),
        ];
        outside(&repo, &changes);

        let followed = follow(&repo, session);
        let (new_base, tip) = (followed.base, followed.id);
        // Untouched files follow main; the session's file is as the session left it.
        assert_eq!(read(&repo, tip, "lib/util.typ").unwrap(), "#let x = 2\n");
        assert_eq!(read(&repo, tip, "new.typ").unwrap(), "outside");
        assert_eq!(read(&repo, tip, "main.typ").unwrap(), "= Mine\n");
        // The session still changes exactly what it changed before.
        assert_eq!(
            changed_files(&repo, new_base, tip).unwrap(),
            [ChangedFile {
                path: "main.typ".into(),
                kind: ChangeKind::Modified,
            }]
        );
        assert!(matches!(
            commit_all(&repo, session, "Mine"),
            Squash::Committed(_)
        ));
    }

    #[test]
    fn follow_with_no_session_changes_just_moves_to_head() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let head = outside(&repo, &[put("main.typ", "= Theirs\n")]);
        let followed = follow(&repo, session);
        assert_eq!(followed.main, head);
        let files = |commit: Oid| repo.find_commit(commit).unwrap().tree_id();
        assert_eq!(files(followed.base), files(head));
        assert_eq!(files(followed.id), files(head));
    }

    #[test]
    fn follow_leaves_a_file_both_sides_changed_to_conflict_at_commit() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let session = edit(&repo, session, &[put("main.typ", "= Mine\n")]);
        outside(&repo, &[put("main.typ", "= Theirs\n")]);

        let followed = follow(&repo, session);
        let tip = followed.id;
        assert_eq!(read(&repo, tip, "main.typ").unwrap(), "= Mine\n");
        let found = conflicts(&repo, followed).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].path, "main.typ");
        assert!(matches!(&found[0].between, Between::Texts { .. }));
    }

    #[test]
    fn follow_handles_files_the_session_added_and_deleted() {
        let (_dir, _remote, repo) = fixture();
        let (session, _) = start_session(&repo);
        let changes = [
            put("added.typ", "new"),
            Change::Delete {
                path: "lib/util.typ".into(),
            },
        ];
        let session = edit(&repo, session, &changes);
        outside(&repo, &[put("other.typ", "x")]);

        let followed = follow(&repo, session);
        let (new_base, tip) = (followed.base, followed.id);
        assert_eq!(paths(&repo, tip), ["added.typ", "main.typ", "other.typ"]);
        assert_eq!(
            paths(&repo, new_base),
            ["lib/util.typ", "main.typ", "other.typ"]
        );
    }

    #[test]
    fn resolve_keeping_mine_or_theirs_lets_the_commit_through() {
        for (keep, expected) in [(Keep::Mine, "= Mine\n"), (Keep::Theirs, "= Theirs\n")] {
            let (_dir, _remote, repo) = fixture();
            let (session, _) = start_session(&repo);
            let mine = [put("main.typ", "= Mine\n"), put("extra.typ", "kept")];
            let session = edit(&repo, session, &mine);
            outside(&repo, &[put("main.typ", "= Theirs\n")]);

            let session = follow(&repo, session);
            let found = conflicts(&repo, session).unwrap().remove(0);
            let seen = Seen {
                mine: &found.mine_version,
                theirs: &found.theirs_version,
            };
            let Resolved::Done { open: settled, .. } =
                resolve(&repo, session, "main.typ", keep, seen).unwrap()
            else {
                panic!("expected the conflict to be settled");
            };
            assert!(conflicts(&repo, settled).unwrap().is_empty());
            let Squash::Committed(commit) = commit_all(&repo, settled, "Resolved") else {
                panic!("expected a commit");
            };
            assert_eq!(read(&repo, commit, "main.typ").unwrap(), expected);
            // The session's other changes are committed either way.
            assert_eq!(read(&repo, commit, "extra.typ").unwrap(), "kept");
        }
    }
}
