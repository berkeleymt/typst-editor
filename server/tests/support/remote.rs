//! A git repository on disk standing in for one on GitHub, and what other
//! people do to it: push commits.

use std::path::{Path, PathBuf};

use git2::{Oid, Repository, Signature};

pub struct Remote {
    path: PathBuf,
}

impl Remote {
    pub fn create(path: &Path, files: &[(&str, &str)]) -> Self {
        let remote = Self::create_empty(path);
        remote.push("Initial files", files);
        remote
    }

    pub fn create_empty(path: &Path) -> Self {
        std::fs::create_dir_all(path).unwrap();
        let repo = Repository::init_bare(path).unwrap();
        repo.set_head("refs/heads/main").unwrap();
        Self {
            path: path.to_owned(),
        }
    }

    fn repo(&self) -> Repository {
        Repository::open_bare(&self.path).unwrap()
    }

    /// Someone else pushes a commit to `main` that writes `files`.
    pub fn push(&self, message: &str, files: &[(&str, &str)]) -> Oid {
        let files: Vec<(&str, &[u8])> = files.iter().map(|(p, c)| (*p, c.as_bytes())).collect();
        self.push_bytes(message, &files)
    }

    /// The same, by a named author.
    pub fn push_as(&self, author: &str, message: &str, files: &[(&str, &str)]) -> Oid {
        let files: Vec<(&str, &[u8])> = files.iter().map(|(p, c)| (*p, c.as_bytes())).collect();
        self.push_bytes_as(author, message, &files)
    }

    /// The same, for files that aren't text.
    pub fn push_bytes(&self, message: &str, files: &[(&str, &[u8])]) -> Oid {
        self.push_bytes_as("Someone Else", message, files)
    }

    /// A commit to `main` that changes no files, with this author email and time.
    pub fn push_signed(&self, message: &str, email: &str, seconds: i64) -> Oid {
        let repo = self.repo();
        let main = repo.find_reference("refs/heads/main").unwrap();
        let parent = main.peel_to_commit().unwrap();
        let time = git2::Time::new(seconds, 0);
        let who = Signature::new("Someone", email, &time).unwrap();
        let tree = parent.tree().unwrap();
        repo.commit(
            Some("refs/heads/main"),
            &who,
            &who,
            message,
            &tree,
            &[&parent],
        )
        .unwrap()
    }

    fn push_bytes_as(&self, author: &str, message: &str, files: &[(&str, &[u8])]) -> Oid {
        let repo = self.repo();
        let parent = repo
            .find_reference("refs/heads/main")
            .ok()
            .map(|r| r.peel_to_commit().unwrap());
        let mut tree = parent.as_ref().map(|c| c.tree().unwrap());
        for (path, content) in files {
            let blob = repo.blob(content).unwrap();
            let mut index = git2::Index::new().unwrap();
            if let Some(tree) = &tree {
                index.read_tree(tree).unwrap();
            }
            index
                .add(&git2::IndexEntry {
                    ctime: git2::IndexTime::new(0, 0),
                    mtime: git2::IndexTime::new(0, 0),
                    dev: 0,
                    ino: 0,
                    mode: 0o100644,
                    uid: 0,
                    gid: 0,
                    file_size: 0,
                    id: blob,
                    flags: 0,
                    flags_extended: 0,
                    path: path.as_bytes().to_vec(),
                })
                .unwrap();
            tree = Some(repo.find_tree(index.write_tree_to(&repo).unwrap()).unwrap());
        }
        let tree = tree.unwrap_or_else(|| {
            let empty = repo.treebuilder(None).unwrap().write().unwrap();
            repo.find_tree(empty).unwrap()
        });
        let who = Signature::now(author, "else@example.org").unwrap();
        let parents: Vec<_> = parent.iter().collect();
        repo.commit(
            Some("refs/heads/main"),
            &who,
            &who,
            message,
            &tree,
            &parents,
        )
        .unwrap()
    }

    /// Someone else pushes a commit to `main` that deletes `path`.
    pub fn delete(&self, message: &str, path: &str) -> Oid {
        let repo = self.repo();
        let parent = repo.find_commit(self.head()).unwrap();
        let mut index = git2::Index::new().unwrap();
        index.read_tree(&parent.tree().unwrap()).unwrap();
        index.remove(Path::new(path), 0).unwrap();
        let tree = repo.find_tree(index.write_tree_to(&repo).unwrap()).unwrap();
        let who = Signature::now("Someone Else", "else@example.org").unwrap();
        repo.commit(
            Some("refs/heads/main"),
            &who,
            &who,
            message,
            &tree,
            &[&parent],
        )
        .unwrap()
    }

    /// Someone else moves a file and leaves it reading `content`.
    pub fn rename(&self, from: &str, to: &str, content: &str) -> Oid {
        let repo = self.repo();
        let parent = repo.find_commit(self.head()).unwrap();
        let blob = repo.blob(content.as_bytes()).unwrap();
        let tree = git2::build::TreeUpdateBuilder::new()
            .remove(from)
            .unwrap()
            .upsert(to, blob, git2::FileMode::Blob)
            .unwrap()
            .create_updated(&repo, &parent.tree().unwrap())
            .unwrap();
        let tree = repo.find_tree(tree).unwrap();
        let who = Signature::now("Someone Else", "else@example.org").unwrap();
        let head = Some("refs/heads/main");
        repo.commit(head, &who, &who, "Rename", &tree, &[&parent])
            .unwrap()
    }

    pub fn head(&self) -> Oid {
        self.repo().refname_to_id("refs/heads/main").unwrap()
    }

    /// Someone else force-pushes `main` to `commit`.
    pub fn force(&self, commit: Oid) {
        self.repo()
            .reference("refs/heads/main", commit, true, "force-push")
            .unwrap();
    }

    /// Someone else makes a branch or tag (a full ref name) at `main`.
    pub fn create_ref(&self, name: &str) {
        self.repo()
            .reference(name, self.head(), true, "create")
            .unwrap();
    }

    pub fn delete_ref(&self, name: &str) {
        self.repo().find_reference(name).unwrap().delete().unwrap();
    }

    /// Makes the repository run `script` as a git hook.
    pub fn hook(&self, name: &str, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        let hooks = self.repo().path().join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        std::fs::write(hooks.join(name), script).unwrap();
        std::fs::set_permissions(hooks.join(name), PermissionsExt::from_mode(0o755)).unwrap();
    }

    /// The commits on `main`, newest first.
    pub fn log(&self) -> Vec<Commit> {
        let repo = self.repo();
        let mut walk = repo.revwalk().unwrap();
        walk.push(self.head()).unwrap();
        walk.map(|id| {
            let commit = repo.find_commit(id.unwrap()).unwrap();
            Commit {
                author: commit.author().name().unwrap().to_owned(),
                email: commit.author().email().unwrap().to_owned(),
                message: commit.message().unwrap().to_owned(),
                parents: commit.parent_count(),
            }
        })
        .collect()
    }

    /// The ids of a commit's parents.
    pub fn parents(&self, commit: Oid) -> Vec<Oid> {
        self.repo()
            .find_commit(commit)
            .unwrap()
            .parent_ids()
            .collect()
    }

    /// A file's content on `main`, if it is there.
    pub fn read(&self, path: &str) -> Option<String> {
        self.read_at(self.head(), path)
    }

    /// A file's content at `commit`, if it is there.
    /// Someone else pushes a commit to `main` that makes `path` executable.
    pub fn make_executable(&self, message: &str, path: &str) -> Oid {
        let repo = self.repo();
        let parent = repo.find_commit(self.head()).unwrap();
        let mut index = git2::Index::new().unwrap();
        index.read_tree(&parent.tree().unwrap()).unwrap();
        let mut entry = index.get_path(Path::new(path), 0).unwrap();
        entry.mode = 0o100755;
        index.add(&entry).unwrap();
        let tree = repo.find_tree(index.write_tree_to(&repo).unwrap()).unwrap();
        let who = Signature::now("Someone Else", "else@example.org").unwrap();
        repo.commit(
            Some("refs/heads/main"),
            &who,
            &who,
            message,
            &tree,
            &[&parent],
        )
        .unwrap()
    }

    /// Someone else pushes a commit to `main` with the files `commit` has.
    pub fn commit_tree_of(&self, message: &str, commit: Oid) -> Oid {
        let repo = self.repo();
        let parent = repo.find_commit(self.head()).unwrap();
        let tree = repo.find_commit(commit).unwrap().tree().unwrap();
        let who = Signature::now("Someone Else", "else@example.org").unwrap();
        let main = Some("refs/heads/main");
        repo.commit(main, &who, &who, message, &tree, &[&parent])
            .unwrap()
    }

    /// Someone else pushes a commit to `main` that makes `path` a link to `target`.
    pub fn link(&self, message: &str, path: &str, target: &str) -> Oid {
        let repo = self.repo();
        let parent = repo.find_commit(self.head()).unwrap();
        let blob = repo.blob(target.as_bytes()).unwrap();
        let tree = git2::build::TreeUpdateBuilder::new()
            .upsert(path, blob, git2::FileMode::Link)
            .unwrap()
            .create_updated(&repo, &parent.tree().unwrap())
            .unwrap();
        let tree = repo.find_tree(tree).unwrap();
        let who = Signature::now("Someone Else", "else@example.org").unwrap();
        let main = Some("refs/heads/main");
        repo.commit(main, &who, &who, message, &tree, &[&parent])
            .unwrap()
    }

    /// Whether `path` is a link at `commit`.
    pub fn is_link_at(&self, commit: Oid, path: &str) -> bool {
        let repo = self.repo();
        let tree = repo.find_commit(commit).unwrap().tree().unwrap();
        tree.get_path(Path::new(path)).unwrap().filemode() == 0o120000
    }

    /// Whether `path` is an executable file at `commit`.
    pub fn is_executable_at(&self, commit: Oid, path: &str) -> bool {
        let repo = self.repo();
        let tree = repo.find_commit(commit).unwrap().tree().unwrap();
        let entry = tree.get_path(Path::new(path)).unwrap();
        entry.filemode() == 0o100755
    }

    pub fn read_at(&self, commit: Oid, path: &str) -> Option<String> {
        self.read_bytes_at(commit, path)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
    }

    pub fn read_bytes(&self, path: &str) -> Option<Vec<u8>> {
        self.read_bytes_at(self.head(), path)
    }

    fn read_bytes_at(&self, commit: Oid, path: &str) -> Option<Vec<u8>> {
        let repo = self.repo();
        let tree = repo.find_commit(commit).unwrap().tree().unwrap();
        let entry = tree.get_path(Path::new(path)).ok()?;
        Some(repo.find_blob(entry.id()).unwrap().content().to_vec())
    }

    /// Every ref in the repository; the editor must only ever move `main`.
    pub fn refs(&self) -> Vec<String> {
        let repo = self.repo();
        let mut names: Vec<String> = repo
            .references()
            .unwrap()
            .map(|r| r.unwrap().name().unwrap().to_owned())
            .collect();
        names.sort();
        names
    }
}

#[derive(Debug)]
pub struct Commit {
    pub author: String,
    pub email: String,
    pub message: String,
    pub parents: usize,
}
