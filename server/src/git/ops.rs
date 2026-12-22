//! Git operations on one bare repository. Blocking; run through `RepoHandle`.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use git2::{
    FileMode, ObjectType, Oid, Repository, Signature, TreeWalkMode, TreeWalkResult,
    build::TreeUpdateBuilder,
};
use serde::Serialize;

/// Refs the editor owns. Never pushed.
pub fn session_ref(session_id: &str) -> String {
    format!("refs/editor/sessions/{session_id}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TreeEntry {
    pub path: String,
    /// The blob id, which changes exactly when the content does.
    pub blob: String,
    pub size: u64,
}

pub enum Change {
    Put { path: String, content: Vec<u8> },
    Delete { path: String },
    Rename { from: String, to: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChangedFile {
    pub path: String,
    pub kind: ChangeKind,
}

pub struct Author {
    pub name: String,
    pub email: String,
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

/// Brings every branch up to date with the remote.
pub fn fetch(repo: &Repository) -> Result<()> {
    repo.find_remote("origin")?
        .fetch(&[] as &[&str], None, None)
        .context("fetching from the remote")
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
                let mode = if entry.kind() == Some(ObjectType::Tree) {
                    FileMode::Tree
                } else if entry.filemode() == i32::from(FileMode::BlobExecutable) {
                    FileMode::BlobExecutable
                } else {
                    FileMode::Blob
                };
                update.remove(from)?;
                update.upsert(to, entry.id(), mode)?;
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
            });
        }
    }
    Ok(files)
}

/// Squashes what the session changed since `base` into one commit on top of
/// `branch`, and moves `branch` to it. Writes nothing if the branch changed
/// the same files in a way that doesn't merge cleanly.
pub fn squash(
    repo: &Repository,
    branch: &str,
    base: Oid,
    session: Oid,
    author: &Author,
    message: &str,
) -> Result<Squash> {
    let branch_ref = format!("refs/heads/{branch}");
    let head = repo.find_commit(repo.refname_to_id(&branch_ref)?)?;
    let base_tree = repo.find_commit(base)?.tree()?;
    let session_tree = repo.find_commit(session)?.tree()?;
    if session_tree.id() == base_tree.id() {
        return Ok(Squash::NothingToCommit);
    }

    let mut merged = repo.merge_trees(&base_tree, &head.tree()?, &session_tree, None)?;
    if merged.has_conflicts() {
        let mut paths: Vec<String> = merged
            .conflicts()?
            .filter_map(|c| c.ok())
            .filter_map(|c| c.our.or(c.their).or(c.ancestor))
            .map(|entry| String::from_utf8_lossy(&entry.path).into_owned())
            .collect();
        paths.sort();
        paths.dedup();
        return Ok(Squash::Conflicts(paths));
    }

    let tree = repo.find_tree(merged.write_tree_to(repo)?)?;
    if tree.id() == head.tree_id() {
        // The branch already has exactly these changes.
        return Ok(Squash::NothingToCommit);
    }
    let author = signature(author)?;
    let committer = Signature::now("BMT Typst", "typst@berkeley.mt")?;
    let commit = repo.commit(
        Some(&branch_ref),
        &author,
        &committer,
        message,
        &tree,
        &[&head],
    )?;
    Ok(Squash::Committed(commit))
}

/// Pushes `branch`. Fails, changing nothing, if the remote has moved on.
pub fn push(repo: &Repository, branch: &str) -> Result<()> {
    let mut rejected = None;
    {
        let mut callbacks = git2::RemoteCallbacks::new();
        callbacks.push_update_reference(|_, status| {
            rejected = status.map(str::to_owned);
            Ok(())
        });
        let mut options = git2::PushOptions::new();
        options.remote_callbacks(callbacks);
        repo.find_remote("origin")?
            .push(
                &[format!("refs/heads/{branch}:refs/heads/{branch}")],
                Some(&mut options),
            )
            .context("pushing to the remote")?;
    }
    match rejected {
        Some(reason) => bail!("the remote rejected the push: {reason}"),
        None => Ok(()),
    }
}

fn signature(author: &Author) -> Result<Signature<'static>> {
    Ok(Signature::now(&author.name, &author.email)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn author() -> Author {
        Author {
            name: "Ada".into(),
            email: "ada@berkeley.mt".into(),
        }
    }

    fn put(path: &str, content: &str) -> Change {
        Change::Put {
            path: path.into(),
            content: content.into(),
        }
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
        fetch(&repo).unwrap();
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
                    kind: ChangeKind::Added
                },
                ChangedFile {
                    path: "main.typ".into(),
                    kind: ChangeKind::Modified
                },
            ]
        );

        let Squash::Committed(commit) =
            squash(&repo, "main", base, tip, &author(), "Edit title").unwrap()
        else {
            panic!("expected a commit");
        };
        push(&repo, "main").unwrap();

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
            squash(&repo, "main", base, tip, &author(), "Mine").unwrap()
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
        let Squash::Conflicts(paths) = squash(&repo, "main", base, tip, &author(), "Mine").unwrap()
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
            squash(&repo, "main", base, tip, &author(), "Nothing").unwrap(),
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
        squash(&repo, "main", base, tip, &author(), "Mine").unwrap();
        assert!(push(&repo, "main").is_err());
    }
}
