//! Git operations on one bare repository. Blocking; run through `RepoHandle`.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow, bail};
use git2::{
    FileMode, ObjectType, Oid, Repository, Signature, TreeWalkMode, TreeWalkResult,
    build::TreeUpdateBuilder,
};
use serde::Serialize;

use super::parts::{Part, parts};

/// Refs the editor owns. Never pushed.
pub fn session_ref(session_id: &str) -> String {
    format!("refs/editor/sessions/{session_id}")
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    /// Moved from `from`; it may have been edited as well.
    Renamed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ChangedFile {
    pub path: String,
    pub kind: ChangeKind,
    /// Where a renamed file used to be.
    pub from: Option<String>,
}

/// The recorded renames `(from, to)` that are renames right now: `from` is
/// gone from the session and `to` is new in it.
fn current_renames<'a>(
    changed: &[ChangedFile],
    renames: &'a [(String, String)],
) -> Vec<&'a (String, String)> {
    let is = |path: &str, kind| changed.iter().any(|f| f.path == path && f.kind == kind);
    let mut current: Vec<&(String, String)> = Vec::new();
    for rename in renames {
        let (from, to) = rename;
        if is(from, ChangeKind::Deleted)
            // A link replaced by a file counts as deleted and added.
            && !is(from, ChangeKind::Added)
            && is(to, ChangeKind::Added)
            && !current.iter().any(|(taken, _)| taken == from)
        {
            current.push(rename);
        }
    }
    current
}

/// `changed` with each renamed file as one change instead of a deleted file
/// and an added one.
pub fn with_renames(changed: Vec<ChangedFile>, renames: &[(String, String)]) -> Vec<ChangedFile> {
    let current = current_renames(&changed, renames);
    changed
        .iter()
        .filter(|f| !current.iter().any(|(from, _)| *from == f.path))
        .map(|f| match current.iter().find(|(_, to)| *to == f.path) {
            Some((from, _)) => ChangedFile {
                path: f.path.clone(),
                kind: ChangeKind::Renamed,
                from: Some(from.clone()),
            },
            None => f.clone(),
        })
        .collect()
}

/// `paths`, with the other side of every renamed file among them added, so
/// that half a rename is never committed or discarded.
pub fn with_both_sides(
    mut paths: Vec<String>,
    changed: &[ChangedFile],
    renames: &[(String, String)],
) -> Vec<String> {
    for (from, to) in current_renames(changed, renames) {
        match (paths.contains(from), paths.contains(to)) {
            (true, false) => paths.push(to.clone()),
            (false, true) => paths.push(from.clone()),
            _ => {}
        }
    }
    paths
}

/// What the session's file `path` was called when its edits started: its old
/// name if the session renamed it.
pub fn name_before(
    repo: &Repository,
    base: Oid,
    session: Oid,
    renames: &[(String, String)],
    path: &str,
) -> Result<String> {
    let changed = changed_files(repo, base, session)?;
    let current = current_renames(&changed, renames);
    let from = current.iter().find(|(_, to)| to == path);
    Ok(from.map_or(path, |(from, _)| from).to_owned())
}

/// The three trees to merge to commit the session on top of `head`.
struct Sides<'r> {
    base: git2::Tree<'r>,
    head: git2::Tree<'r>,
    session: git2::Tree<'r>,
}

/// The sides, with the files the session renamed at their new names in all of
/// them, so that each is compared with itself and not taken for a deleted
/// file and an added one.
fn sides<'r>(
    repo: &'r Repository,
    head: Oid,
    base: Oid,
    session: Oid,
    renames: &[(String, String)],
) -> Result<Sides<'r>> {
    let tree = |commit: Oid| -> Result<git2::Tree<'r>> { Ok(repo.find_commit(commit)?.tree()?) };
    let mut sides = Sides {
        base: tree(base)?,
        head: tree(head)?,
        session: tree(session)?,
    };
    let (mut base_update, mut head_update) = (TreeUpdateBuilder::new(), TreeUpdateBuilder::new());
    for (from, to) in current_renames(&changed_files(repo, base, session)?, renames) {
        let Some((id, mode)) = plain_file(&sides.base, from) else {
            continue;
        };
        let Some((their_id, their_mode)) = plain_file(&sides.head, from) else {
            // Deleted by the branch, which may have a folder or a link there
            // now: the session's file stays, as one it added.
            base_update.remove(from)?;
            continue;
        };
        // What the branch has where the file moved to is what it clashes with.
        if !is_free(&sides.base, to) || !is_free(&sides.head, to) {
            continue;
        }
        base_update.remove(from)?;
        base_update.upsert(to, id, mode)?;
        head_update.remove(from)?;
        head_update.upsert(to, their_id, their_mode)?;
    }
    sides.base = repo.find_tree(base_update.create_updated(repo, &sides.base)?)?;
    sides.head = repo.find_tree(head_update.create_updated(repo, &sides.head)?)?;
    Ok(sides)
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
        paths = with_both_sides(paths, changed, renames);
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

/// Opens the bare clone at `path`, cloning `url` first if it isn't there.
pub fn open_or_clone(path: &Path, url: &str) -> Result<Repository> {
    if path.exists() {
        return Repository::open_bare(path).with_context(|| format!("opening {}", path.display()));
    }
    let repo = Repository::init_bare(path)?;
    repo.remote_with_fetch("origin", url, "+refs/heads/*:refs/heads/*")?;
    Ok(repo)
}

/// How to authenticate to the remote: a GitHub App installation token, or
/// nothing for a remote that needs none.
pub type Token = Option<String>;

fn callbacks(token: &Token) -> git2::RemoteCallbacks<'_> {
    let mut callbacks = git2::RemoteCallbacks::new();
    if let Some(token) = token {
        callbacks
            .credentials(move |_, _, _| git2::Cred::userpass_plaintext("x-access-token", token));
    }
    callbacks
}

/// The remote repository said no or couldn't be reached. Unlike other
/// failures, the person committing is told this reason.
#[derive(Debug)]
pub enum RemoteError {
    /// The remote took the connection and refused the push (a hook, branch
    /// protection); the text is the remote's own.
    Refused(String),
    /// The remote couldn't be reached or didn't let the editor in.
    Unreachable(&'static str),
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => write!(f, "the repository refused the push: {reason}"),
            Self::Unreachable(reason) => write!(f, "{reason}"),
        }
    }
}

impl std::error::Error for RemoteError {}

const UNREACHABLE: &str = "the repository couldn't be reached";
const NOT_FOUND: &str = "the repository wasn't found";
const NO_ACCESS: &str = "the editor was refused access to the repository";

/// A failed fetch or push, as a `RemoteError` when the remote is the cause.
/// The error's own text can name hosts and paths, so it only goes to the log.
fn remote_error(e: git2::Error, doing: &'static str) -> anyhow::Error {
    use git2::{ErrorClass, ErrorCode};
    // Over HTTP, a refusal only shows as the status code in the error's text.
    let status = |code: &str| {
        e.class() == ErrorClass::Http && e.message().ends_with(&format!("status code: {code}"))
    };
    let reason = match (e.code(), e.class()) {
        (ErrorCode::Auth, _) => NO_ACCESS,
        _ if status("401") || status("403") => NO_ACCESS,
        (ErrorCode::NotFound, ErrorClass::Repository | ErrorClass::Http) => NOT_FOUND,
        _ if status("404") => NOT_FOUND,
        (_, ErrorClass::Net | ErrorClass::Http | ErrorClass::Ssl | ErrorClass::Ssh) => UNREACHABLE,
        (_, ErrorClass::Os) => UNREACHABLE,
        _ => return anyhow::Error::new(e).context(doing),
    };
    tracing::warn!("{doing}: {e}");
    anyhow::Error::new(RemoteError::Unreachable(reason)).context(doing)
}

/// What a repository named for a new workspace turns out to be.
#[derive(Debug, PartialEq, Eq)]
pub enum Remote {
    Ready,
    /// No commits yet, on any branch.
    Empty,
    NoSuchBranch,
}

/// Asks the remote at `url` whether it has `branch`, without a clone.
pub fn check_remote(url: &str, branch: &str, token: &Token) -> Result<Remote> {
    let mut remote = git2::Remote::create_detached(url)?;
    let connection = remote
        .connect_auth(git2::Direction::Fetch, Some(callbacks(token)), None)
        .map_err(|e| remote_error(e, "looking at the remote"))?;
    let wanted = format!("refs/heads/{branch}");
    let mut found = Remote::Empty;
    for head in connection.list()? {
        // `name` panics on a name that isn't UTF-8, which git allows; the
        // branch asked for is another one.
        match std::panic::catch_unwind(AssertUnwindSafe(|| head.name())) {
            Ok(name) if name == wanted => return Ok(Remote::Ready),
            Ok(name) if !name.starts_with("refs/heads/") => {}
            _ => found = Remote::NoSuchBranch,
        }
    }
    Ok(found)
}

/// Brings `branch` up to date with the remote. Only that branch: a branch that
/// was replaced on the remote by one inside it (`x` by `x/y`) can't be fetched
/// while the old one is still here, and would fail the whole fetch. Tags likewise.
pub fn fetch(repo: &Repository, branch: &str, token: &Token) -> Result<()> {
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks(token));
    options.download_tags(git2::AutotagOption::None);
    repo.find_remote("origin")?
        .fetch(
            &[format!("+refs/heads/{branch}:refs/heads/{branch}")],
            Some(&mut options),
            None,
        )
        .map_err(|e| remote_error(e, "fetching from the remote"))
}

pub fn branch_head(repo: &Repository, branch: &str) -> Result<Oid> {
    repo.refname_to_id(&format!("refs/heads/{branch}"))
        .with_context(|| format!("branch {branch} not found"))
}

pub fn ref_head(repo: &Repository, name: &str) -> Result<Oid> {
    Ok(repo.refname_to_id(name)?)
}

pub fn set_ref(repo: &Repository, name: &str, commit: Oid, log: &str) -> Result<()> {
    repo.reference(name, commit, true, log)?;
    Ok(())
}

pub fn delete_ref(repo: &Repository, name: &str) -> Result<()> {
    match repo.find_reference(name) {
        Ok(mut r) => Ok(r.delete()?),
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Every file at `commit`, sorted by path.
pub fn list_files(repo: &Repository, commit: Oid) -> Result<Vec<TreeEntry>> {
    let tree = repo.find_commit(commit)?.tree()?;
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
    let tree = repo.find_commit(commit)?.tree()?;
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
    let tree = repo.find_commit(commit)?.tree()?;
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

/// Applies `changes` on top of the commit `refname` points at, as one new
/// commit, and moves the ref to it. Changes that change nothing add no commit.
pub fn commit_changes(
    repo: &Repository,
    refname: &str,
    changes: &[Change],
    author: &Author,
    message: &str,
) -> Result<Oid> {
    let parent = repo.find_commit(repo.refname_to_id(refname)?)?;
    let base = parent.tree()?;
    let mut update = TreeUpdateBuilder::new();
    for change in changes {
        match change {
            Change::Put { path, content } => {
                // Keep the executable bit of a file that already has one.
                let mode = match base.get_path(Path::new(path)) {
                    Ok(e) if e.filemode() == i32::from(FileMode::BlobExecutable) => {
                        FileMode::BlobExecutable
                    }
                    _ => FileMode::Blob,
                };
                update.upsert(path, repo.blob(content)?, mode)?;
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
    let tree = repo.find_tree(update.create_updated(repo, &base)?)?;
    if tree.id() == base.id() {
        return Ok(parent.id());
    }
    let sig = signature(author)?;
    Ok(repo.commit(Some(refname), &sig, &sig, message, &tree, &[&parent])?)
}

/// A file as git holds it: its content's id, and its mode, which tells links
/// and executable files from plain ones.
pub type Entry = (Oid, i32);

/// The file `path` at `commit`; `None` if it isn't there or is a folder.
pub fn file_entry(repo: &Repository, commit: Oid, path: &str) -> Result<Option<Entry>> {
    let tree = repo.find_commit(commit)?.tree()?;
    Ok(entry_at(&tree, path).filter(|_| !is_folder(&tree, path)))
}

/// `content` as the file `path` at `commit`, still executable if that is.
pub fn content_entry(repo: &Repository, commit: Oid, path: &str, content: &[u8]) -> Result<Entry> {
    let executable = i32::from(FileMode::BlobExecutable);
    let now = file_entry(repo, commit, path)?;
    let mode = match now {
        Some((_, mode)) if mode == executable => mode,
        _ => FileMode::Blob.into(),
    };
    Ok((repo.blob(content)?, mode))
}

/// The files that putting a file at `path` would replace, with their content:
/// the one there now, those in a folder there, or one named like a folder that
/// `path` is in.
pub fn in_the_way(repo: &Repository, commit: Oid, path: &str) -> Result<Vec<(String, Vec<u8>)>> {
    let mut files = folder_files(repo, commit, path)?;
    let folders = path.match_indices('/').map(|(end, _)| &path[..end]);
    for file in folders.chain([path]) {
        if let Some(content) = read_file(repo, commit, file)? {
            files.push((file.to_owned(), content));
        }
    }
    Ok(files)
}

/// Makes each file exactly what is given, or deletes it, as one new commit on
/// `refname`. Files and folders in the way go (see `in_the_way`).
pub fn put_back(
    repo: &Repository,
    refname: &str,
    files: &[(String, Option<Entry>)],
    author: &Author,
) -> Result<()> {
    let parent = repo.find_commit(repo.refname_to_id(refname)?)?;
    let tree = with_entries(repo, parent.tree()?, files)?;
    if tree.id() != parent.tree_id() {
        let sig = signature(author)?;
        repo.commit(Some(refname), &sig, &sig, AUTOSAVE, &tree, &[&parent])?;
    }
    Ok(())
}

/// Copies the file `path` beside itself, under a name that is free, and returns
/// that name: `intro-copy.typ`, then `intro-copy-2.typ`. `None` if there is no
/// such file. No spaces in it, as path completions can't read those.
pub fn duplicate_file(
    repo: &Repository,
    refname: &str,
    path: &str,
    author: &Author,
) -> Result<Option<String>> {
    let tip = ref_head(repo, refname)?;
    let Some(entry) = file_entry(repo, tip, path)? else {
        return Ok(None);
    };
    let tree = repo.find_commit(tip)?.tree()?;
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
    put_back(repo, refname, &[(copy.clone(), Some(entry))], author)?;
    Ok(Some(copy))
}

/// The files in the folder `path` at `commit`, with their content; none if
/// `path` isn't a folder there.
pub fn folder_files(repo: &Repository, commit: Oid, path: &str) -> Result<Vec<(String, Vec<u8>)>> {
    let tree = repo.find_commit(commit)?.tree()?;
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
pub fn file_version(repo: &Repository, commit: Oid, path: &str) -> Result<Option<String>> {
    let tree = repo.find_commit(commit)?.tree()?;
    Ok(tree
        .get_path(Path::new(path))
        .ok()
        .map(|entry| entry.id().to_string()))
}

/// Whether some of what the session changed is in `head` too: a change that is
/// no longer the session's own.
pub fn has_settled_changes(repo: &Repository, base: Oid, session: Oid, head: Oid) -> Result<bool> {
    let tree = |commit: Oid| -> Result<git2::Tree> { Ok(repo.find_commit(commit)?.tree()?) };
    let (base_tree, session_tree, head_tree) = (tree(base)?, tree(session)?, tree(head)?);
    for file in changed_files(repo, base, session)? {
        if is_settled(&base_tree, &session_tree, &head_tree, &file.path)
            || with_shared_changes(repo, &base_tree, &session_tree, &head_tree, &file.path)?
                .is_some()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether `tree` has a file where `path` needs a folder.
fn is_blocked(tree: &git2::Tree, path: &str) -> bool {
    path.match_indices('/').any(|(end, _)| {
        let folder = &path[..end];
        entry_at(tree, folder).is_some() && !is_folder(tree, folder)
    })
}

/// Whether `head` has all of the session's change to `path`. A file both
/// added is the branch's, also if only one of the two can run.
fn is_settled(base: &git2::Tree, session: &git2::Tree, head: &git2::Tree, path: &str) -> bool {
    let now = regular_file(session, path);
    entry_at(session, path) == entry_at(head, path)
        || (regular_file(base, path).is_none() && now.is_some() && now == regular_file(head, path))
}

/// The content of `path` if it is a file that isn't a link.
fn regular_file(tree: &git2::Tree, path: &str) -> Option<Oid> {
    let entry = tree.get_path(Path::new(path)).ok()?;
    let regular = matches!(file_mode(&entry), FileMode::Blob | FileMode::BlobExecutable);
    (regular && entry.kind() == Some(ObjectType::Blob)).then(|| entry.id())
}

fn entry_id(tree: &git2::Tree, path: &str) -> Option<Oid> {
    tree.get_path(Path::new(path)).ok().map(|entry| entry.id())
}

/// `path` as `base` has it, plus the changes to it that the session and `head`
/// both made. `None` if they made none, or it isn't a text file in all three.
fn with_shared_changes(
    repo: &Repository,
    base: &git2::Tree,
    session: &git2::Tree,
    head: &git2::Tree,
    path: &str,
) -> Result<Option<Oid>> {
    // The same content is shared as a whole, also if it isn't text. Only
    // whether the file can run may still differ.
    let (was, now) = (regular_file(base, path), regular_file(session, path));
    if was.is_some() && now.is_some() && was != now && now == regular_file(head, path) {
        return Ok(now);
    }
    let text = |tree: &git2::Tree| -> Option<git2::Blob> {
        let entry = tree.get_path(Path::new(path)).ok()?;
        let blob = repo.find_blob(entry.id()).ok()?;
        (!blob.is_binary()).then_some(blob)
    };
    let (Some(base), Some(session), Some(head)) = (text(base), text(session), text(head)) else {
        return Ok(None);
    };
    let theirs = line_edits(base.content(), head.content())?;
    let mut shared = line_edits(base.content(), session.content())?;
    shared.retain(|edit| theirs.contains(edit));
    if shared.is_empty() {
        return Ok(None);
    }
    let mut lines: Vec<&[u8]> = lines(base.content());
    for edit in shared.iter().rev() {
        lines.splice(edit.replaced.clone(), edit.with.iter().copied());
    }
    Ok(Some(repo.blob(&lines.concat())?))
}

/// Some lines (counted from 0) of a text replaced by others.
#[derive(PartialEq)]
struct LineEdit<'a> {
    replaced: std::ops::Range<usize>,
    with: Vec<&'a [u8]>,
}

/// What turns `old` into `new`, from top to bottom.
fn line_edits<'a>(old: &[u8], new: &'a [u8]) -> Result<Vec<LineEdit<'a>>> {
    let mut options = git2::DiffOptions::new();
    options.context_lines(0).interhunk_lines(0);
    let patch = git2::Patch::from_buffers(old, None, new, None, Some(&mut options))?;
    let new = lines(new);
    // Hunks count lines from 1, and an empty side is given as the line before it.
    let range = |start: u32, count: u32| {
        let start = start as usize - usize::from(count > 0);
        start..start + count as usize
    };
    let mut edits = Vec::new();
    for index in 0..patch.num_hunks() {
        let (hunk, _) = patch.hunk(index)?;
        let replaced = range(hunk.old_start(), hunk.old_lines());
        let with = &new[range(hunk.new_start(), hunk.new_lines())];
        if replaced.len() == with.len() {
            // Neighbouring lines, each replaced by one: separate edits, so that
            // one of them can be shared without the other.
            edits.extend(replaced.zip(with).map(|(line, with)| LineEdit {
                replaced: line..line + 1,
                with: vec![*with],
            }));
        } else {
            edits.push(LineEdit {
                replaced,
                with: with.to_vec(),
            });
        }
    }
    Ok(edits)
}

/// The text's lines, each with its line ending.
fn lines(text: &[u8]) -> Vec<&[u8]> {
    text.split_inclusive(|byte| *byte == b'\n').collect()
}

/// The summary of commits made for a session to start from (see `follow`).
const SESSION_BASE: &str = "Session base";

/// The summary of every commit a session's ref has on top of its base.
pub const AUTOSAVE: &str = "Autosave";

/// What the session at `tip` is compared against. Its ref moves to a new base
/// just before that is `recorded`, so someone only looking at the session, with
/// nothing holding it still, can find the ref on a base that isn't recorded yet.
pub fn session_base(repo: &Repository, recorded: Oid, tip: Oid) -> Result<Oid> {
    let mut commit = repo.find_commit(tip)?;
    while commit.id() != recorded && commit.summary().ok().flatten() == Some(AUTOSAVE) {
        let Ok(parent) = commit.parent(0) else {
            return Ok(recorded);
        };
        commit = parent;
    }
    Ok(commit.id())
}

/// The default branch's commit that a session based on `base` is on.
pub fn branch_commit(repo: &Repository, base: Oid) -> Result<Oid> {
    let mut commit = repo.find_commit(base)?;
    // Commits on the branch are by the people who made them, not the editor.
    let editor = editor_signature()?;
    while commit.summary().ok().flatten() == Some(SESSION_BASE)
        && commit.author().email_bytes() == editor.email_bytes()
        && commit.parent_count() == 1
    {
        commit = commit.parent(0)?;
    }
    Ok(commit.id())
}

/// Marks, in a session's base commit, a file that base has with changes from
/// both sides already in it: `Started-from: <version on the branch> <path>`.
const STARTED_FROM: &str = "Started-from: ";

/// The version on the default branch that the session's edits to `path`
/// started from; `None` if the file didn't exist then.
pub fn started_from(repo: &Repository, base: Oid, path: &str) -> Result<Option<String>> {
    match started_from_marks(repo, base)?
        .into_iter()
        .find(|(_, marked)| marked == path)
    {
        Some((version, _)) => Ok(Some(version)),
        None => file_version(repo, base, path),
    }
}

/// The base commit's marks, as `(version, path)`.
fn started_from_marks(repo: &Repository, base: Oid) -> Result<Vec<(String, String)>> {
    let commit = repo.find_commit(base)?;
    let message = commit.message().unwrap_or_default();
    Ok(message
        .lines()
        .filter_map(|line| line.strip_prefix(STARTED_FROM)?.split_once(' '))
        .map(|(version, path)| (version.to_owned(), path.to_owned()))
        .collect())
}

fn session_base_message(marks: &[(String, String)]) -> String {
    let marks = marks
        .iter()
        .map(|(version, path)| format!("\n{STARTED_FROM}{version} {path}"));
    format!("{SESSION_BASE}\n{}", marks.collect::<String>())
}

/// What the session changed relative to `base`.
pub fn changed_files(repo: &Repository, base: Oid, session: Oid) -> Result<Vec<ChangedFile>> {
    let old = repo.find_commit(base)?.tree()?;
    let new = repo.find_commit(session)?.tree()?;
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
                from: None,
            });
        }
    }
    Ok(files)
}

/// `changes` between `base` and `session` as text for a person or a model to
/// read, at most about `max_bytes` of it, shared evenly by the files.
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
        let from = change.from.as_ref().unwrap_or(path);
        let mut file = match change.kind {
            ChangeKind::Added => format!("Added {path}\n"),
            ChangeKind::Deleted => format!("Deleted {path}\n"),
            ChangeKind::Renamed => format!("Renamed {from} to {path}\n"),
            ChangeKind::Modified => format!("Changed {path}\n"),
        };
        let old = read_file(repo, base, from)?.unwrap_or_default();
        let new = read_file(repo, session, path)?.unwrap_or_default();
        let mut patch = git2::Patch::from_buffers(&old, None, &new, None, None)?;
        let patch = patch.to_buf()?;
        let patch = String::from_utf8_lossy(&patch);
        // Files that aren't text have no hunks.
        if let Some(hunks) = patch.find("\n@@") {
            file.push_str(&patch[hunks + 1..]);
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
        text.push('\n');
    }
    Ok(text)
}

/// A commit holding only the session's changes to `paths`: `base` with those
/// files as the session has them. `None` if one of them isn't a changed file.
pub fn select(repo: &Repository, base: Oid, session: Oid, paths: &[String]) -> Result<Option<Oid>> {
    let base_commit = repo.find_commit(base)?;
    let session_tree = repo.find_commit(session)?.tree()?;
    let changed = changed_files(repo, base, session)?;
    let mut files = Vec::new();
    for path in paths {
        if !changed.iter().any(|file| file.path == *path) {
            return Ok(None);
        }
        let entry = entry_at(&session_tree, path).filter(|_| !is_folder(&session_tree, path));
        files.push((path.clone(), entry));
    }
    let tree = with_entries(repo, base_commit.tree()?, &files)?;
    let sig = editor_signature()?;
    Ok(Some(repo.commit(
        None,
        &sig,
        &sig,
        "Chosen files",
        &tree,
        &[&base_commit],
    )?))
}

/// A conflict that was settled in the session before committing.
#[derive(Debug, Clone)]
pub struct Settled {
    pub path: String,
    /// What the file was called when the session's edits started.
    pub path_before: String,
    /// The session's version before it was settled; `None` if it had deleted the file.
    pub ours: Option<Vec<u8>>,
    /// Identifies the version the session's edits started from; `None` if
    /// the file didn't exist then.
    pub base_version: Option<String>,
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
/// Follows it: who edited that file in the session, separated by `; `.
const EDITED_BY_TRAILER: &str = "Session-side-by: ";

/// How far back to look for the commit a settled file's edits started from.
const FORK_SEARCH: usize = 2000;

/// The commit the session's side of the settled files started from: the
/// newest one on the branch where a file still has the version the edits
/// began with, and the oldest of those if the files differ. `head` itself if
/// one can't be found.
fn fork_point<'r>(head: &git2::Commit<'r>, settled: &[Settled]) -> Result<git2::Commit<'r>> {
    let mut waiting: Vec<&Settled> = settled.iter().collect();
    let mut commit = head.clone();
    for _ in 0..FORK_SEARCH {
        let tree = commit.tree()?;
        waiting.retain(|file| {
            let version = tree
                .get_path(Path::new(&file.path_before))
                .ok()
                .map(|e| e.id().to_string());
            version != file.base_version
        });
        if waiting.is_empty() {
            return Ok(commit);
        }
        match commit.parent(0) {
            Ok(parent) => commit = parent,
            Err(_) => break,
        }
    }
    Ok(head.clone())
}

/// Squashes what the session changed since `base` into one commit on top of
/// `branch`, for `push` to move the branch to. Writes nothing if the branch
/// changed the same files in a way that doesn't merge cleanly.
///
/// If conflicts were `settled` on the way, two commits are written instead,
/// so that a wrong choice can be seen and undone from the history: the
/// session's side as it was before settling, on top of the commit it started
/// from, and a merge of that with the branch holding the settled result.
#[allow(clippy::too_many_arguments)]
pub fn squash(
    repo: &Repository,
    branch: &str,
    base: Oid,
    session: Oid,
    author: &Author,
    message: &str,
    settled: &[Settled],
    renames: &[(String, String)],
) -> Result<Squash> {
    let branch_ref = format!("refs/heads/{branch}");
    let head = repo.find_commit(repo.refname_to_id(&branch_ref)?)?;
    let base_tree = repo.find_commit(base)?.tree()?;
    let session_tree = repo.find_commit(session)?.tree()?;
    if session_tree.id() == base_tree.id() && settled.is_empty() {
        return Ok(Squash::NothingToCommit);
    }

    let sides = sides(repo, head.id(), base, session, renames)?;
    let mut merged = repo.merge_trees(&sides.base, &sides.head, &sides.session, None)?;
    let conflicting = conflicts_in(&merged, &sides)?;
    if !conflicting.is_empty() {
        return Ok(Squash::Conflicts(conflicting));
    }

    let tree = repo.find_tree(merged.write_tree_to(repo)?)?;
    let author = signature(author)?;
    let committer = editor_signature()?;
    if settled.is_empty() {
        if tree.id() == head.tree_id() {
            // The branch already has exactly these changes.
            return Ok(Squash::NothingToCommit);
        }
        let commit = repo.commit(None, &author, &committer, message, &tree, &[&head])?;
        return Ok(Squash::Committed(commit));
    }

    // The session's side: where it started, with the files being committed as
    // the session had them, the settled ones from before they were settled.
    let fork = fork_point(&head, settled)?;
    let fork_tree = fork.tree()?;
    let mut files: Vec<(String, Option<(Oid, FileMode)>)> = Vec::new();
    for file in changed_files(repo, base, session)? {
        if settled.iter().any(|s| s.path == file.path) {
            continue;
        }
        let entry = session_tree.get_path(Path::new(&file.path)).ok();
        files.push((file.path, entry.map(|e| (e.id(), file_mode(&e)))));
    }
    // The settled ones go last: where one was a file and is now a folder the
    // session has since edited in, the file is what the session's side had.
    for file in settled {
        let mode = [&session_tree, &head.tree()?, &fork_tree]
            .iter()
            // A folder there now says nothing about the file `ours` was.
            .filter_map(|tree| tree.get_path(Path::new(&file.path)).ok())
            .find(|e| e.kind() != Some(ObjectType::Tree))
            .map(|e| file_mode(&e))
            .unwrap_or(FileMode::Blob);
        let entry = match &file.ours {
            Some(content) => Some((repo.blob(content)?, mode)),
            // No file, but it can be a folder the session kept.
            None => entry_at(&session_tree, &file.path)
                .filter(|_| is_folder(&session_tree, &file.path))
                .map(|(id, _)| (id, FileMode::Tree)),
        };
        files.push((file.path.clone(), entry));
    }
    // Deletions go first: a settled path without a file was deleted, or was a
    // folder, whose files are then put in.
    files.sort_by_key(|(_, entry)| entry.is_some());
    let mut ours_tree = fork_tree.clone();
    for (path, entry) in &files {
        let entry = entry.map(|(id, mode)| (id, i32::from(mode)));
        ours_tree = with_entry(repo, &ours_tree, path, entry)?;
    }
    let summary = message.lines().next().unwrap_or_default();
    let ours_commit = repo.commit(
        None,
        &author,
        &committer,
        &format!("Before settling conflicts: {summary}"),
        &ours_tree,
        &[&fork],
    )?;

    let trailers: Vec<String> = settled
        .iter()
        .map(|file| {
            let names = file.edited_by.join("; ");
            format!("{SETTLED_TRAILER}{}\n{EDITED_BY_TRAILER}{names}", file.path)
        })
        .collect();
    let commit = repo.commit(
        None,
        &author,
        &committer,
        &with_trailers(message, &trailers),
        &tree,
        &[&head, &repo.find_commit(ours_commit)?],
    )?;
    Ok(Squash::Committed(commit))
}

/// Brings a session up to date with a newer default-branch commit `head`.
///
/// Files the session hasn't changed take `head`'s version, and so do files it
/// changed only in ways that `head` has too. Other files it has changed are left
/// exactly as they are, and so is what they are compared
/// against: the returned base is a commit on top of `head` that still holds
/// the old version of those files, except for changes that both sides made.
/// Committing later merges the two, so an
/// outside change to a file the session also changed shows up then, as a
/// clean merge or a conflict.
///
/// Returns the session's new `(base, tip)`; its ref is moved to the tip.
pub fn follow(repo: &Repository, base: Oid, session_ref: &str, head: Oid) -> Result<(Oid, Oid)> {
    let tip = repo.refname_to_id(session_ref)?;
    let base_tree = repo.find_commit(base)?.tree()?;
    let tip_tree = repo.find_commit(tip)?.tree()?;
    let head_commit = repo.find_commit(head)?;
    let head_tree = head_commit.tree()?;

    // What the session changed in the same way as `head` is no longer the
    // session's change. Were it kept as one, a later revert on the default
    // branch would be undone by the session's next commit. So the session is
    // compared against a version that already has it.
    let mut base_update = TreeUpdateBuilder::new();
    let mut changed: Vec<ChangedFile> = Vec::new();
    for file in changed_files(repo, base, tip)? {
        let (path, tip_entry) = (&file.path, entry_at(&tip_tree, &file.path));
        // Both sides can also have dropped a file for a folder, or `head` for
        // nothing: then only what is in the session's folder is its change.
        let no_file = |tree| entry_at(tree, path).is_none() || is_folder(tree, path);
        if is_settled(&base_tree, &tip_tree, &head_tree, path)
            || (no_file(&tip_tree) && no_file(&head_tree))
        {
            continue;
        }
        // Kept only as part of a folder that clashed with a file (see `overlay`),
        // which is gone from `head` now: what became of it there goes.
        if entry_at(&base_tree, path).is_none()
            && !is_blocked(&head_tree, path)
            && started_from(repo, base, path)? == file_version(repo, tip, path)?
        {
            continue;
        }
        if let Some(shared) = with_shared_changes(repo, &base_tree, &tip_tree, &head_tree, path)? {
            let mode = file_mode(&base_tree.get_path(Path::new(path))?);
            if Some((shared, i32::from(mode))) == tip_entry {
                continue;
            }
            base_update.upsert(path, shared, mode)?;
        }
        changed.push(file);
    }
    let base_tree = repo.find_tree(base_update.create_updated(repo, &base_tree)?)?;
    if changed.is_empty() {
        set_ref(repo, session_ref, head, "follow")?;
        return Ok((head, head));
    }

    // `head`, with each file the session changed put back to `from`'s version.
    // Where `head` has a file named like a folder the session's file is in,
    // that file is left out, so the two clash at commit instead of the
    // session's files silently replacing it. The session keeps the whole folder
    // then: all of it is the session's side of the clash, edited there or not.
    let overlay = |from: &git2::Tree, folders: Option<&git2::Tree>| -> Result<git2::Tree> {
        let mut tree = head_tree.clone();
        for file in &changed {
            let entry = entry_at(from, &file.path);
            for (end, _) in file.path.match_indices('/') {
                let folder = &file.path[..end];
                // Only where the session has a folder there. And checked in
                // `tree` too: an earlier file of the same folder has already
                // put the folder in place.
                // A file `from` has as well stays: the session is already
                // compared against it, as after settling this same clash.
                let from_has_file = entry_at(from, folder).is_some() && !is_folder(from, folder);
                let in_the_way = is_folder(&tip_tree, folder)
                    && !from_has_file
                    && entry_at(&tree, folder).is_some()
                    && !is_folder(&tree, folder);
                if in_the_way {
                    tree = with_entry(
                        repo,
                        &tree,
                        folder,
                        folders.and_then(|f| entry_at(f, folder)),
                    )?;
                }
            }
            tree = with_entry(repo, &tree, &file.path, entry)?;
        }
        Ok(tree)
    };
    let new_base_tree = overlay(&base_tree, None)?;
    let new_tip_tree = overlay(&tip_tree, Some(&tip_tree))?;

    let mut marks = Vec::new();
    for file in &changed {
        let version = started_from(repo, base, &file.path)?;
        let compared = entry_id(&base_tree, &file.path).map(|id| id.to_string());
        if let Some(version) = version.filter(|version| Some(version) != compared.as_ref()) {
            marks.push((version, file.path.clone()));
        }
    }
    // The unedited files of a folder kept whole are marked with what they are, to
    // tell them from the session's edits once the clash is gone.
    let diff = repo.diff_tree_to_tree(Some(&new_base_tree), Some(&new_tip_tree), None)?;
    for file in diff.deltas().map(|delta| delta.new_file()) {
        let Some(path) = file.path().and_then(Path::to_str) else {
            continue;
        };
        if !changed.iter().any(|f| f.path == path) {
            marks.push((file.id().to_string(), path.to_owned()));
        }
    }
    let sig = editor_signature()?;
    let new_base = repo.commit(
        None,
        &sig,
        &sig,
        &session_base_message(&marks),
        &new_base_tree,
        &[&head_commit],
    )?;
    let new_tip = repo.commit(
        None,
        &sig,
        &sig,
        AUTOSAVE,
        &new_tip_tree,
        &[&repo.find_commit(new_base)?],
    )?;
    set_ref(repo, session_ref, new_tip, "follow")?;
    Ok((new_base, new_tip))
}

/// The versions of a file that can't be merged at commit. When both sides are
/// text, the changes that really clash can be settled one by one and sent
/// back as merged text; otherwise it is one side or the other.
#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Conflict {
    pub path: String,
    /// The version both sides started from; `None` if the file didn't exist
    /// then or isn't text.
    pub base: Option<String>,
    /// The session's version; `None` if the session deleted it or it isn't text.
    pub mine: Option<String>,
    /// The default branch's version, likewise.
    pub theirs: Option<String>,
    /// Identifies the default branch's version, to send back when settling
    /// with merged text; `None` if the default branch deleted the file.
    pub theirs_version: Option<String>,
    /// Identifies the session's version, to send back when settling so that
    /// text typed since isn't overwritten; `None` if the session deleted the file.
    pub mine_version: Option<String>,
    /// Set when one side has a folder where the other has a file: which side
    /// the folder is on. That side's text is `None`; taking it takes the
    /// folder and drops the other side's file.
    pub folder: Option<Side>,
    /// The file cut into what merges by itself and what is to be settled;
    /// `None` if either side isn't text.
    pub parts: Option<Vec<Part>>,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Mine,
    Theirs,
}

/// The files that committing the session onto `branch` would conflict on.
pub fn conflicts(
    repo: &Repository,
    branch: &str,
    base: Oid,
    session: Oid,
    renames: &[(String, String)],
) -> Result<Vec<Conflict>> {
    let head = branch_head(repo, branch)?;
    let sides = sides(repo, head, base, session, renames)?;
    let version = |tree: &git2::Tree, path: &str| {
        let entry = tree.get_path(Path::new(path)).ok()?;
        Some(entry.id().to_string())
    };
    let text = |tree: &git2::Tree, path: &str| -> Option<String> {
        let blob = repo.find_blob(tree.get_path(Path::new(path)).ok()?.id());
        String::from_utf8(blob.ok()?.content().to_vec()).ok()
    };
    conflicting_paths(repo, &sides)?
        .into_iter()
        .map(|path| {
            let base = text(&sides.base, &path);
            let mine = text(&sides.session, &path);
            let theirs = text(&sides.head, &path);
            let parts = match (&mine, &theirs) {
                (Some(mine), Some(theirs)) => Some(parts(base.as_deref(), mine, theirs)?),
                _ => None,
            };
            Ok(Conflict {
                base,
                mine,
                theirs,
                parts,
                theirs_version: version(&sides.head, &path),
                mine_version: version(&sides.session, &path),
                folder: if is_folder(&sides.head, &path) {
                    Some(Side::Theirs)
                } else if is_folder(&sides.session, &path) {
                    Some(Side::Mine)
                } else {
                    None
                },
                path,
            })
        })
        .collect()
}

/// Whether committing the session onto `branch` would conflict on `path`.
pub fn is_conflicting(
    repo: &Repository,
    branch: &str,
    base: Oid,
    session: Oid,
    renames: &[(String, String)],
    path: &str,
) -> Result<bool> {
    let sides = sides(repo, branch_head(repo, branch)?, base, session, renames)?;
    Ok(conflicting_paths(repo, &sides)?
        .iter()
        .any(|conflicting| conflicting == path))
}

fn conflicting_paths(repo: &Repository, sides: &Sides) -> Result<Vec<String>> {
    let merged = repo.merge_trees(&sides.base, &sides.head, &sides.session, None)?;
    conflicts_in(&merged, sides)
}

fn conflicts_in(merged: &git2::Index, sides: &Sides) -> Result<Vec<String>> {
    let mut paths: Vec<String> = merged
        .conflicts()?
        .filter_map(|c| c.ok())
        .filter_map(|c| c.our.or(c.their).or(c.ancestor))
        .map(|entry| String::from_utf8_lossy(&entry.path).into_owned())
        .collect();
    // Git misses some files that one side has where the other has a folder.
    // Writing the merge would lose one of the two.
    let all: HashSet<String> = merged
        .iter()
        .map(|entry| String::from_utf8_lossy(&entry.path).into_owned())
        .collect();
    let folders = all.iter().flat_map(|path| {
        let ends = path.match_indices('/').map(|(end, _)| end);
        ends.map(|end| &path[..end])
    });
    paths.extend(folders.filter(|f| all.contains(*f)).map(str::to_owned));
    paths.sort();
    paths.dedup();
    // A file the branch renamed is listed under its new name too, where the
    // session has nothing to settle.
    let changed = |path: &String| entry_at(&sides.session, path) != entry_at(&sides.base, path);
    if paths.iter().any(changed) {
        paths.retain(changed);
    }
    Ok(paths)
}

pub enum Keep {
    /// The session's version replaces the default branch's.
    Mine,
    /// The session takes the default branch's version, dropping its own changes to the file.
    Theirs,
    /// Text put together from both, against the default branch's version
    /// `theirs_version` (see `Conflict`).
    Merged {
        text: String,
        theirs_version: String,
    },
}

pub enum Resolved {
    /// The session's new base; its ref has moved to the settled version.
    Done(Oid),
    /// One of the two versions is no longer the one the choice was made looking at.
    Stale,
    /// One side deleted the file or it isn't text, so there is nothing to merge into.
    NotText,
    /// The default branch has a folder where the session's file is.
    Folder,
}

/// The versions of a conflicting file a choice was made looking at; each is
/// checked against the file as it is now when given.
#[derive(Clone, Copy, Default)]
pub struct Seen<'a> {
    /// The session's version (`mine_version` of `Conflict`).
    pub mine: Option<&'a str>,
    /// The default branch's version; `Some(None)` when the file was deleted there.
    pub theirs: Option<Option<&'a str>>,
}

/// Settles a conflict on `path`, so the next commit goes through. If the
/// session renamed the file, the default branch has it as `path_before`.
#[allow(clippy::too_many_arguments)]
pub fn resolve(
    repo: &Repository,
    branch: &str,
    base: Oid,
    session_ref: &str,
    path: &str,
    path_before: &str,
    keep: Keep,
    seen: Seen,
) -> Result<Resolved> {
    let (mine_version, theirs_seen) = (seen.mine, seen.theirs);
    let head = branch_head(repo, branch)?;
    let head_tree = repo.find_commit(head)?.tree()?;
    let base_commit = repo.find_commit(base)?;
    let tip = repo.refname_to_id(session_ref)?;
    let tip_commit = repo.find_commit(tip)?;

    // The same file as the one compared in `sides`.
    let moved = is_free(&head_tree, path) && plain_file(&head_tree, path_before).is_some();
    let theirs_path = if moved { path_before } else { path };
    let theirs = head_tree.get_path(Path::new(theirs_path)).ok();

    // The choice was made looking at an older text than the session has now.
    if let Some(seen) = mine_version
        && file_version(repo, tip, path)?.as_deref() != Some(seen)
    {
        return Ok(Resolved::Stale);
    }
    // Or at an older version than the default branch has now (`None` in
    // `theirs_seen`: the file was deleted there).
    let theirs_version = theirs.as_ref().map(|entry| entry.id().to_string());
    let theirs_seen = match &keep {
        Keep::Merged { theirs_version, .. } => Some(Some(theirs_version.as_str())),
        _ => theirs_seen,
    };
    if theirs_seen.is_some_and(|seen| seen != theirs_version.as_deref()) {
        return Ok(Resolved::Stale);
    }
    if matches!(keep, Keep::Merged { .. }) {
        let is_text = |commit: Oid, path: &str| -> Result<bool> {
            Ok(read_file(repo, commit, path)?.is_some_and(|b| String::from_utf8(b).is_ok()))
        };
        if !is_text(head, theirs_path)? || !is_text(tip, path)? {
            return Ok(Resolved::NotText);
        }
    }

    // Keeping a file where the default branch has a folder would delete
    // everything in that folder.
    if matches!(keep, Keep::Mine) && is_folder(&head_tree, path) {
        return Ok(Resolved::Folder);
    }

    // `tree` with the file as the default branch has it now, called `path`.
    let with_theirs = |tree: &git2::Tree, path: &str| -> Result<git2::Tree> {
        let theirs = theirs.as_ref().map(|entry| (entry.id(), entry.filemode()));
        with_entry(repo, tree, path, theirs)
    };

    // Comparing against the default branch's version makes the session's
    // version of the file the only change to it.
    let new_base_tree = with_theirs(&base_commit.tree()?, theirs_path)?;
    let new_tip_tree = match keep {
        Keep::Mine => tip_commit.tree()?,
        Keep::Theirs => with_theirs(&tip_commit.tree()?, path)?,
        Keep::Merged { text, .. } => {
            let tree = tip_commit.tree()?;
            let mode = file_mode(&tree.get_path(Path::new(path))?);
            let mut update = TreeUpdateBuilder::new();
            update.upsert(path, repo.blob(text.as_bytes())?, mode)?;
            repo.find_tree(update.create_updated(repo, &tree)?)?
        }
    };
    let mut marks = started_from_marks(repo, base)?;
    // Keeping a folder keeps every file in it, edited or not.
    let inside = format!("{path}/");
    marks.retain(|(_, marked)| marked != path && !marked.starts_with(&inside));
    let sig = editor_signature()?;
    let new_base = repo.commit(
        None,
        &sig,
        &sig,
        &session_base_message(&marks),
        &new_base_tree,
        &[&base_commit],
    )?;
    let new_tip = repo.commit(
        None,
        &sig,
        &sig,
        AUTOSAVE,
        &new_tip_tree,
        &[&repo.find_commit(new_base)?],
    )?;
    set_ref(repo, session_ref, new_tip, "resolve")?;
    Ok(Resolved::Done(new_base))
}

/// The file `path` in `tree`; `None` if that is a folder or a link, or nothing.
fn plain_file(tree: &git2::Tree, path: &str) -> Option<(Oid, FileMode)> {
    let entry = tree.get_path(Path::new(path)).ok()?;
    let is_plain =
        entry.kind() == Some(ObjectType::Blob) && entry.filemode() != i32::from(FileMode::Link);
    is_plain.then(|| (entry.id(), file_mode(&entry)))
}

/// Whether `tree` has nothing at `path` and no file where it needs a folder.
fn is_free(tree: &git2::Tree, path: &str) -> bool {
    let path = Path::new(path);
    let mut folders = path
        .ancestors()
        .skip(1)
        .filter(|f| !f.as_os_str().is_empty());
    tree.get_path(path).is_err()
        && folders.all(|folder| {
            let entry = tree.get_path(folder);
            entry.map_or(true, |entry| entry.kind() == Some(ObjectType::Tree))
        })
}

/// `tree` with `path` holding `entry` (an object id and its file mode), or
/// nothing. Whatever is in the way goes: a file where a folder of `path` has
/// to be, a folder where the file has to be. Folders left empty are dropped.
fn with_entry<'r>(
    repo: &'r Repository,
    tree: &git2::Tree,
    path: &str,
    entry: Option<(Oid, i32)>,
) -> Result<git2::Tree<'r>> {
    fn set(
        repo: &Repository,
        tree: Option<&git2::Tree>,
        parts: &[&str],
        entry: Option<(Oid, i32)>,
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
    // Deletions first, so that none takes away what was just put there.
    let (deleted, put): (Vec<_>, Vec<_>) = files.iter().partition(|(_, entry)| entry.is_none());
    for (path, entry) in deleted.into_iter().chain(put) {
        tree = with_entry(repo, &tree, path, *entry)?;
    }
    Ok(tree)
}

/// What `tree` has at `path`, as `with_entry` takes it.
fn entry_at(tree: &git2::Tree, path: &str) -> Option<(Oid, i32)> {
    let entry = tree.get_path(Path::new(path)).ok()?;
    Some((entry.id(), entry.filemode()))
}

fn is_folder(tree: &git2::Tree, path: &str) -> bool {
    let entry = tree.get_path(Path::new(path)).ok();
    entry.is_some_and(|entry| entry.kind() == Some(ObjectType::Tree))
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
pub struct ChangesCache(Mutex<HashMap<Oid, Arc<[ChangedFile]>>>);

impl ChangesCache {
    fn of(&self, repo: &Repository, commit: &git2::Commit) -> Result<Arc<[ChangedFile]>> {
        if let Some(files) = self.0.lock().unwrap().get(&commit.id()) {
            return Ok(files.clone());
        }
        let files: Arc<[ChangedFile]> = commit_changes_of(repo, commit)?.into();
        self.0.lock().unwrap().insert(commit.id(), files.clone());
        Ok(files)
    }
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

#[derive(Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct SearchHit {
    pub path: String,
    /// Counted from 1.
    #[ts(type = "number")]
    pub line: usize,
    /// Where the match starts in the line, counted from 1 in UTF-16 units as the editor does.
    #[ts(type = "number")]
    pub column: usize,
    /// The line, or the part of it around the match.
    pub text: String,
}

/// The text of a file, or None if it isn't a text file. Excel also saves CSV
/// files as UTF-16, which starts with a byte order mark, and as Windows-1252,
/// which nothing marks.
fn readable(bytes: &[u8]) -> Option<Cow<'_, str>> {
    use encoding_rs::{UTF_16BE, UTF_16LE, WINDOWS_1252};
    if let Some((encoding, mark)) = encoding_rs::Encoding::for_bom(bytes)
        && (encoding == UTF_16LE || encoding == UTF_16BE)
    {
        return encoding.decode_without_bom_handling_and_without_replacement(&bytes[mark..]);
    }
    // A PDF can look like text, but what it says isn't written there as such.
    if bytes.contains(&0) || bytes.starts_with(b"%PDF-") {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.into());
    }
    // Any bytes can be read as Windows-1252, but only text has no control characters.
    let is_text = |b: &u8| !b.is_ascii_control() || b.is_ascii_whitespace();
    bytes
        .iter()
        .all(is_text)
        .then(|| WINDOWS_1252.decode_without_bom_handling(bytes).0)
}

/// Where `query`, in lower case, first is in `line`, ignoring case.
fn find_ignoring_case(line: &str, query: &str) -> Option<usize> {
    let at = line.to_lowercase().find(query)?;
    // A letter's lower case can be longer or shorter than the letter.
    let mut lower = 0;
    line.char_indices().find_map(|(start, c)| {
        lower += c.to_lowercase().map(char::len_utf8).sum::<usize>();
        (at < lower).then_some(start)
    })
}

/// Cuts a long line to the part around the byte `at`, so that one minified
/// file can't flood the results.
fn around(line: &str, at: usize) -> String {
    const LONGEST: usize = 200;
    const BEFORE: usize = 40;
    let start = line.len() - line.trim_start().len();
    let line = line.trim_end();
    if line[start..].chars().count() <= LONGEST {
        return line[start..].to_owned();
    }
    let before = line[start..at].chars().count();
    let skipped = before.saturating_sub(BEFORE);
    let shown: String = line[start..].chars().skip(skipped).take(LONGEST).collect();
    let ellipsis = if skipped > 0 { "…" } else { "" };
    format!("{ellipsis}{shown}")
}

/// Lines containing `query` (ignoring case) in the text files at `commit`.
pub fn search(repo: &Repository, commit: Oid, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    let query = query.to_lowercase();
    let mut hits = Vec::new();
    for file in list_files(repo, commit)? {
        let blob = repo.find_blob(Oid::from_str(&file.blob)?)?;
        let Some(text) = readable(blob.content()) else {
            continue;
        };
        for (index, line) in text.lines().enumerate() {
            if let Some(at) = find_ignoring_case(line, &query) {
                hits.push(SearchHit {
                    path: file.path.clone(),
                    line: index + 1,
                    column: line[..at].encode_utf16().count() + 1,
                    text: around(line, at),
                });
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}

/// What is being pushed. The local branch only moves once the remote has it,
/// so nobody is shown a commit that then turns out not to exist.
const OUTGOING: &str = "refs/editor/outgoing";

/// Pushes `commit` as the new head of `branch`. Fails, changing nothing, if
/// the remote has moved on.
pub fn push(repo: &Repository, branch: &str, commit: Oid, token: &Token) -> Result<()> {
    set_ref(repo, OUTGOING, commit, "push")?;
    let mut rejected = None;
    // What the remote prints while it decides, such as a hook's explanation.
    let said = std::cell::RefCell::new(Vec::new());
    {
        let mut callbacks = callbacks(token);
        callbacks.push_update_reference(|_, status| {
            rejected = status.map(str::to_owned);
            Ok(())
        });
        callbacks.sideband_progress(|text| {
            said.borrow_mut().extend_from_slice(text);
            true
        });
        let mut options = git2::PushOptions::new();
        options.remote_callbacks(callbacks);
        repo.find_remote("origin")?
            .push(
                &[format!("{OUTGOING}:refs/heads/{branch}")],
                Some(&mut options),
            )
            .map_err(|e| remote_error(e, "pushing to the remote"))?;
    }
    let Some(status) = rejected else {
        return set_ref(repo, &format!("refs/heads/{branch}"), commit, "push");
    };
    let said = String::from_utf8_lossy(&said.into_inner()).into_owned();
    let said: Vec<&str> = said
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let reason = if said.is_empty() {
        status
    } else {
        format!("{status} ({})", said.join(" "))
    };
    Err(RemoteError::Refused(reason).into())
}

fn signature(author: &Author) -> Result<Signature<'static>> {
    Ok(Signature::now(&author.name, &author.email)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn author() -> Author {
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

    #[test]
    fn a_file_that_took_a_renamed_links_place_is_kept() {
        let change = |path: &str, kind| ChangedFile {
            path: path.into(),
            kind,
            from: None,
        };
        let changed = vec![
            change("moved.typ", ChangeKind::Added),
            change("style.typ", ChangeKind::Deleted),
            change("style.typ", ChangeKind::Added),
        ];
        let renames = [("style.typ".to_owned(), "moved.typ".to_owned())];
        assert_eq!(with_renames(changed.clone(), &renames), changed);
    }

    fn put(path: &str, content: &str) -> Change {
        Change::Put {
            path: path.into(),
            content: content.into(),
        }
    }

    /// What fetching says when the repository's host answers every request
    /// with this HTTP status.
    fn fetch_answered(status: &str) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/bmt/docs", listener.local_addr().unwrap());
        let response =
            format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let _ = stream.read(&mut [0; 4096]);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init_bare(dir.path()).unwrap();
        repo.remote("origin", &url).unwrap();
        let failed = fetch(&repo, "main", &None).unwrap_err();
        let remote = failed.downcast_ref::<RemoteError>();
        remote.map_or_else(
            || format!("not a remote error: {failed:#}"),
            ToString::to_string,
        )
    }

    #[test]
    fn a_repository_that_is_gone_or_closed_to_the_editor_says_which() {
        assert_eq!(fetch_answered("404 Not Found"), NOT_FOUND);
        assert_eq!(fetch_answered("403 Forbidden"), NO_ACCESS);
        assert_eq!(fetch_answered("401 Unauthorized"), NO_ACCESS);
        assert_eq!(fetch_answered("500 Internal Server Error"), UNREACHABLE);
    }

    /// A remote with one commit on `main`, and a clone of it as the editor keeps.
    fn fixture() -> (tempfile::TempDir, Repository, Repository) {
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

    fn start_session(repo: &Repository) -> (String, Oid) {
        let base = branch_head(repo, "main").unwrap();
        let name = session_ref("s1");
        set_ref(repo, &name, base, "start").unwrap();
        (name, base)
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

        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= New\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        commit_changes(
            &repo,
            &session,
            &[put("a/b/new.typ", "hi")],
            &author(),
            "autosave",
        )
        .unwrap();
        let tip = ref_head(&repo, &session).unwrap();
        assert_eq!(branch_head(&repo, "main").unwrap(), base);
        assert_eq!(
            changed_files(&repo, base, tip).unwrap(),
            [
                ChangedFile {
                    path: "a/b/new.typ".into(),
                    kind: ChangeKind::Added,
                    from: None,
                },
                ChangedFile {
                    path: "main.typ".into(),
                    kind: ChangeKind::Modified,
                    from: None,
                },
            ]
        );

        let Squash::Committed(commit) =
            squash(&repo, "main", base, tip, &author(), "Edit title", &[], &[]).unwrap()
        else {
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
        let tip = commit_changes(&repo, &session, &changes, &author(), "autosave").unwrap();
        assert_eq!(paths(&repo, tip), ["shared/util.typ"]);

        let missing = [Change::Delete {
            path: "nope.typ".into(),
        }];
        assert!(commit_changes(&repo, &session, &missing, &author(), "autosave").is_err());
        let clash = [Change::Rename {
            from: "shared/util.typ".into(),
            to: "shared".into(),
        }];
        assert!(commit_changes(&repo, &session, &clash, &author(), "autosave").is_err());
    }

    #[test]
    fn squash_keeps_outside_changes_to_other_files() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        // Someone else pushes a change to another file.
        commit_changes(
            &repo,
            "refs/heads/main",
            &[put("lib/util.typ", "#let x = 2\n")],
            &author(),
            "outside",
        )
        .unwrap();

        let tip = ref_head(&repo, &session).unwrap();
        let Squash::Committed(commit) =
            squash(&repo, "main", base, tip, &author(), "Mine", &[], &[]).unwrap()
        else {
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
            let renames = [("main.typ".to_owned(), to.to_owned())];
            let [(from, to)] = &renames;
            let rename = Change::Rename {
                from: from.clone(),
                to: to.clone(),
            };
            let tip = commit_changes(&repo, &session, &[rename], &author(), "Autosave").unwrap();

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

            let listed: Vec<String> = conflicts(&repo, "main", base, tip, &renames)
                .unwrap()
                .into_iter()
                .map(|conflict| conflict.path)
                .collect();
            let done = squash(&repo, "main", base, tip, &author(), "Move", &[], &renames).unwrap();
            let files = match done {
                Squash::Committed(commit) => Some(paths(&repo, commit)),
                _ => None,
            };
            drop((parent, tree));
            drop(dir);
            (listed, files)
        };

        // A folder stays where main put it.
        let (listed, files) = commit("final.typ", true, "main.typ/chapter.typ", FileMode::Blob);
        assert!(listed.is_empty());
        assert_eq!(
            files.unwrap(),
            ["final.typ", "lib/util.typ", "main.typ/chapter.typ"]
        );
        // So does the session's file if main only deleted the old one.
        let (listed, files) = commit("final.typ", true, "other.typ", FileMode::Blob);
        assert!(listed.is_empty());
        assert_eq!(files.unwrap(), ["final.typ", "lib/util.typ", "other.typ"]);
        // And a link main put there, which stays a link.
        let (listed, files) = commit("final.typ", false, "main.typ", FileMode::Link);
        assert!(listed.is_empty());
        assert_eq!(files.unwrap(), ["final.typ", "lib/util.typ", "main.typ"]);
        // A file named like the folder it moved to is a conflict, not an error.
        let (listed, files) = commit("notes/main.typ", false, "notes", FileMode::Blob);
        assert_eq!((listed, files), (vec!["notes".to_owned()], None));
    }

    #[test]
    fn a_duplicate_is_the_same_kind_of_file_under_a_free_name() {
        let (_dir, _remote, repo) = fixture();
        let main = "refs/heads/main";
        let link = (repo.blob(b"main.typ").unwrap(), FileMode::Link.into());
        let script = (repo.blob(b"make").unwrap(), FileMode::BlobExecutable.into());
        let files = [
            ("a.b/link.typ".to_owned(), Some(link)),
            ("a.b/run".to_owned(), Some(script)),
            ("a.b/run-copy/inside.typ".to_owned(), Some(link)),
            (".hidden".to_owned(), Some(link)),
        ];
        put_back(&repo, main, &files, &author()).unwrap();

        let duplicate = |path: &str| duplicate_file(&repo, main, path, &author()).unwrap();
        let entry = |path: &str| file_entry(&repo, ref_head(&repo, main).unwrap(), path).unwrap();
        for (path, copy, same) in [
            ("a.b/link.typ", "a.b/link-copy.typ", link),
            ("a.b/link.typ", "a.b/link-copy-2.typ", link),
            ("a.b/run", "a.b/run-copy-2", script),
            (".hidden", ".hidden-copy", link),
        ] {
            assert_eq!(duplicate(path).as_deref(), Some(copy));
            assert_eq!(entry(copy), Some(same));
        }
        assert_eq!(duplicate("a.b"), None);
        assert_eq!(duplicate("missing.typ"), None);
    }

    #[test]
    fn squash_reports_conflicts_and_writes_nothing() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        let outside = commit_changes(
            &repo,
            "refs/heads/main",
            &[put("main.typ", "= Theirs\n")],
            &author(),
            "outside",
        )
        .unwrap();

        let tip = ref_head(&repo, &session).unwrap();
        let Squash::Conflicts(paths) =
            squash(&repo, "main", base, tip, &author(), "Mine", &[], &[]).unwrap()
        else {
            panic!("expected conflicts");
        };
        assert_eq!(paths, ["main.typ"]);
        assert_eq!(branch_head(&repo, "main").unwrap(), outside);
    }

    #[test]
    fn squash_with_no_changes_commits_nothing() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        let tip = ref_head(&repo, &session).unwrap();
        assert!(matches!(
            squash(&repo, "main", base, tip, &author(), "Nothing", &[], &[]).unwrap(),
            Squash::NothingToCommit
        ));
    }

    #[test]
    fn push_fails_when_the_remote_moved_on() {
        let (_dir, remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        commit_changes(
            &remote,
            "refs/heads/main",
            &[put("other.typ", "x")],
            &author(),
            "outside",
        )
        .unwrap();

        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        let tip = ref_head(&repo, &session).unwrap();
        let Squash::Committed(commit) =
            squash(&repo, "main", base, tip, &author(), "Mine", &[], &[]).unwrap()
        else {
            panic!("expected a commit");
        };
        assert!(push(&repo, "main", commit, &None).is_err());
        assert_eq!(branch_head(&repo, "main").unwrap(), base);
    }

    fn read(repo: &Repository, commit: Oid, path: &str) -> Option<String> {
        read_file(repo, commit, path)
            .unwrap()
            .map(|b| String::from_utf8(b).unwrap())
    }

    #[test]
    fn follow_updates_untouched_files_and_keeps_the_sessions_changes() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        let changes = [
            put("lib/util.typ", "#let x = 2\n"),
            put("new.typ", "outside"),
        ];
        let head =
            commit_changes(&repo, "refs/heads/main", &changes, &author(), "outside").unwrap();

        let (new_base, tip) = follow(&repo, base, &session, head).unwrap();
        assert_eq!(ref_head(&repo, &session).unwrap(), tip);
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
                from: None,
            }]
        );
        assert!(matches!(
            squash(&repo, "main", new_base, tip, &author(), "Mine", &[], &[]).unwrap(),
            Squash::Committed(_)
        ));
    }

    #[test]
    fn follow_with_no_session_changes_just_moves_to_head() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        let head = commit_changes(
            &repo,
            "refs/heads/main",
            &[put("main.typ", "= Theirs\n")],
            &author(),
            "outside",
        )
        .unwrap();
        assert_eq!(follow(&repo, base, &session, head).unwrap(), (head, head));
    }

    #[test]
    fn follow_leaves_a_file_both_sides_changed_to_conflict_at_commit() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        commit_changes(
            &repo,
            &session,
            &[put("main.typ", "= Mine\n")],
            &author(),
            "autosave",
        )
        .unwrap();
        let head = commit_changes(
            &repo,
            "refs/heads/main",
            &[put("main.typ", "= Theirs\n")],
            &author(),
            "outside",
        )
        .unwrap();

        let (new_base, tip) = follow(&repo, base, &session, head).unwrap();
        assert_eq!(read(&repo, tip, "main.typ").unwrap(), "= Mine\n");
        let found = conflicts(&repo, "main", new_base, tip, &[]).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].path, "main.typ");
        assert_eq!(found[0].mine.as_deref(), Some("= Mine\n"));
        assert_eq!(found[0].theirs.as_deref(), Some("= Theirs\n"));
    }

    #[test]
    fn follow_handles_files_the_session_added_and_deleted() {
        let (_dir, _remote, repo) = fixture();
        let (session, base) = start_session(&repo);
        let changes = [
            put("added.typ", "new"),
            Change::Delete {
                path: "lib/util.typ".into(),
            },
        ];
        commit_changes(&repo, &session, &changes, &author(), "autosave").unwrap();
        let head = commit_changes(
            &repo,
            "refs/heads/main",
            &[put("other.typ", "x")],
            &author(),
            "outside",
        )
        .unwrap();

        let (new_base, tip) = follow(&repo, base, &session, head).unwrap();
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
            let (session, base) = start_session(&repo);
            let mine = [put("main.typ", "= Mine\n"), put("extra.typ", "kept")];
            commit_changes(&repo, &session, &mine, &author(), "autosave").unwrap();
            commit_changes(
                &repo,
                "refs/heads/main",
                &[put("main.typ", "= Theirs\n")],
                &author(),
                "outside",
            )
            .unwrap();

            let Resolved::Done(new_base) = resolve(
                &repo,
                "main",
                base,
                &session,
                "main.typ",
                "main.typ",
                keep,
                Seen::default(),
            )
            .unwrap() else {
                panic!("expected the conflict to be settled");
            };
            let tip = repo.refname_to_id(&session).unwrap();
            assert!(
                conflicts(&repo, "main", new_base, tip, &[])
                    .unwrap()
                    .is_empty()
            );
            let Squash::Committed(commit) = squash(
                &repo,
                "main",
                new_base,
                tip,
                &author(),
                "Resolved",
                &[],
                &[],
            )
            .unwrap() else {
                panic!("expected a commit");
            };
            assert_eq!(read(&repo, commit, "main.typ").unwrap(), expected);
            // The session's other changes are committed either way.
            assert_eq!(read(&repo, commit, "extra.typ").unwrap(), "kept");
        }
    }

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
    fn search_finds_lines_ignoring_case() {
        let (_dir, _remote, repo) = fixture();
        let head = branch_head(&repo, "main").unwrap();
        assert_eq!(
            search(&repo, head, "TITLE", 50).unwrap(),
            [SearchHit {
                path: "main.typ".into(),
                line: 1,
                column: 3,
                text: "= Title".into()
            }]
        );
        assert_eq!(
            search(&repo, head, "let", 50).unwrap()[0].path,
            "lib/util.typ"
        );
        assert!(search(&repo, head, "absent", 50).unwrap().is_empty());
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
