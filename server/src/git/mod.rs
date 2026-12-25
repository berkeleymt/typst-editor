//! Git is the source of truth for every file. Each workspace has a bare clone
//! on disk with two worker threads, each with its own handle on it, as libgit2
//! repositories aren't thread-safe. One does everything local, such as saving
//! edits. The other does whatever talks to the remote, so that a slow remote
//! holds up nothing else; it is the only one to move the default branch.

pub mod github;
pub mod ops;
pub mod parts;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::Duration,
};

use anyhow::{Context, Result, anyhow};
use git2::Repository;
use tokio::sync::oneshot;
use uuid::Uuid;

type Job = Box<dyn FnOnce(&Repository) + Send>;

/// Runs closures against one repository, one at a time, off the async runtime.
#[derive(Clone)]
pub struct RepoHandle {
    jobs: mpsc::Sender<Job>,
    remote_jobs: mpsc::Sender<Job>,
    path: Arc<PathBuf>,
    changes: Arc<ops::ChangesCache>,
    /// Held while a commit is on its way, and while a session follows the default
    /// branch: so a session stays where the commit was made until that is in.
    /// Editing doesn't wait for it.
    pub following: Arc<tokio::sync::Mutex<()>>,
    /// `owner/name`, and the App to authenticate as, when the remote is GitHub.
    github: Option<(Arc<github::GithubApp>, Arc<str>)>,
}

impl RepoHandle {
    pub(crate) fn spawn(
        local: Repository,
        remote: Repository,
        github: Option<(Arc<github::GithubApp>, Arc<str>)>,
    ) -> Self {
        Self {
            path: Arc::new(local.path().to_owned()),
            changes: Arc::default(),
            following: Arc::default(),
            jobs: worker(local),
            remote_jobs: worker(remote),
            github,
        }
    }

    /// What `ops::fetch` and `ops::push` should authenticate with right now.
    pub async fn token(&self) -> Result<ops::Token> {
        match &self.github {
            Some((app, repo)) => Ok(Some(app.token(repo).await?)),
            None => Ok(None),
        }
    }

    /// Where the bare clone is, for reading objects without queueing behind writes.
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// For work that never talks to the remote.
    pub async fn run<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Repository) -> Result<T> + Send + 'static,
    {
        run_on(&self.jobs, f).await
    }

    /// For reading many commits or every file: on a thread and a repository handle of its
    /// own, so that nothing waits for it.
    pub async fn read_history<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Repository, &ops::ChangesCache) -> Result<T> + Send + 'static,
    {
        let (path, changes) = (self.path.clone(), self.changes.clone());
        tokio::task::spawn_blocking(move || f(&Repository::open_bare(&*path)?, &changes)).await?
    }

    /// For work that fetches or pushes.
    pub async fn run_remote<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Repository) -> Result<T> + Send + 'static,
    {
        run_on(&self.remote_jobs, f).await
    }
}

fn worker(repo: Repository) -> mpsc::Sender<Job> {
    let (jobs, queue) = mpsc::channel::<Job>();
    std::thread::spawn(move || {
        for job in queue {
            job(&repo);
        }
    });
    jobs
}

async fn run_on<T, F>(jobs: &mpsc::Sender<Job>, f: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&Repository) -> Result<T> + Send + 'static,
{
    let (reply, result) = oneshot::channel();
    jobs.send(Box::new(move |repo| {
        // Whoever asked may have given up while this waited for its turn.
        if !reply.is_closed() {
            let _ = reply.send(f(repo));
        }
    }))
    .map_err(|_| anyhow!("the repository worker stopped"))?;
    result
        .await
        .context("the repository worker dropped a job")?
}

/// Gives up on a remote that goes silent for this long. Call it once, before
/// any repository is opened: the setting is libgit2's own, for all of them.
pub fn set_remote_timeout(timeout: Duration) -> Result<()> {
    let millis = timeout.as_millis().try_into()?;
    // SAFETY: nothing else is using libgit2 yet.
    unsafe {
        git2::opts::set_server_connect_timeout_in_milliseconds(millis)?;
        git2::opts::set_server_timeout_in_milliseconds(millis)?;
    }
    Ok(())
}

/// Removes the lock files of a server that died while writing to a repository
/// in `dir`. Git would refuse to write there for as long as they exist.
fn remove_stale_locks(dir: &Path) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    for repo in std::fs::read_dir(dir)? {
        let repo = repo?.path();
        // What is wrong with one repository must not keep the others locked.
        if let Err(e) = remove_stale_locks_in(&repo) {
            tracing::error!("removing stale locks in {}: {e:#}", repo.display());
        }
    }
    Ok(())
}

fn remove_stale_locks_in(repo: &Path) -> Result<()> {
    for name in ["HEAD.lock", "packed-refs.lock", "config.lock"] {
        remove_lock(&repo.join(name))?;
    }
    let mut folders = vec![repo.join("refs")];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                folders.push(entry.path());
            } else if entry.path().extension().is_some_and(|e| e == "lock") {
                remove_lock(&entry.path())?;
            }
        }
    }
    Ok(())
}

fn remove_lock(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => tracing::warn!("removed {}, left by a crash", path.display()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).with_context(|| format!("removing {}", path.display())),
    }
    Ok(())
}

/// The bare clones of every workspace, opened on first use.
pub struct Repos {
    dir: PathBuf,
    /// Prefix a workspace's `owner/name` is appended to, e.g. `https://github.com/`.
    remote_base: String,
    github: Option<Arc<github::GithubApp>>,
    open: Mutex<HashMap<Uuid, RepoHandle>>,
}

impl Repos {
    pub fn new(
        dir: PathBuf,
        remote_base: String,
        github: Option<Arc<github::GithubApp>>,
    ) -> Arc<Self> {
        // This is the only server, and nothing has opened a repository yet.
        if let Err(e) = remove_stale_locks(&dir) {
            tracing::error!("removing the locks a crash left: {e:#}");
        }
        Arc::new(Self {
            dir,
            remote_base,
            github,
            open: Mutex::default(),
        })
    }

    /// Where the workspace's bare clone is, or will be.
    pub fn path(&self, workspace_id: Uuid) -> PathBuf {
        self.dir.join(format!("{workspace_id}.git"))
    }

    /// Whether `repo` can be a workspace with `branch` as its default branch.
    pub async fn check(&self, repo: &str, branch: &str) -> Result<ops::Remote> {
        let token = match &self.github {
            Some(app) => Some(app.token(repo).await?),
            None => None,
        };
        let (url, branch) = (format!("{}{repo}", self.remote_base), branch.to_owned());
        tokio::task::spawn_blocking(move || ops::check_remote(&url, &branch, &token)).await?
    }

    pub async fn get(&self, workspace_id: Uuid, repo: &str) -> Result<RepoHandle> {
        if let Some(handle) = self.open.lock().unwrap().get(&workspace_id) {
            return Ok(handle.clone());
        }
        let path = self.path(workspace_id);
        let url = format!("{}{repo}", self.remote_base);
        std::fs::create_dir_all(&self.dir)?;
        let (local, remote) = tokio::task::spawn_blocking(move || {
            anyhow::Ok((
                ops::open_or_clone(&path, &url)?,
                ops::open_or_clone(&path, &url)?,
            ))
        })
        .await??;
        let mut open = self.open.lock().unwrap();
        let github = self.github.clone().map(|app| (app, Arc::from(repo)));
        // Another request may have opened it meanwhile; keep the first workers.
        Ok(open
            .entry(workspace_id)
            .or_insert_with(|| RepoHandle::spawn(local, remote, github))
            .clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The history is still being read when the other work is asked for, and
    /// only finishes once that is done.
    #[tokio::test]
    async fn reading_history_holds_up_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let local = Repository::init_bare(dir.path()).unwrap();
        let remote = Repository::open_bare(dir.path()).unwrap();
        let repo = RepoHandle::spawn(local, remote, None);

        let (reading, started) = oneshot::channel();
        let (finish, finished) = mpsc::channel();
        let history = tokio::spawn({
            let repo = repo.clone();
            async move {
                repo.read_history(move |_, _| {
                    let _ = reading.send(());
                    Ok(finished.recv_timeout(std::time::Duration::from_secs(20))?)
                })
                .await
            }
        });
        started.await.unwrap();
        repo.run(|_| Ok(())).await.unwrap();
        repo.run_remote(|_| Ok(())).await.unwrap();
        let _ = finish.send(());
        history.await.unwrap().unwrap();
    }
}
