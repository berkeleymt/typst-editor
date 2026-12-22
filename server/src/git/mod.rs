//! Git is the source of truth for every file. Each workspace has a bare clone
//! on disk, owned by one worker thread: libgit2 repositories aren't
//! thread-safe, and one writer at a time keeps ref updates simple.

pub mod ops;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, mpsc},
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
    path: Arc<PathBuf>,
}

impl RepoHandle {
    fn spawn(repo: Repository) -> Self {
        let path = Arc::new(repo.path().to_owned());
        let (jobs, queue) = mpsc::channel::<Job>();
        std::thread::spawn(move || {
            for job in queue {
                job(&repo);
            }
        });
        Self { jobs, path }
    }

    /// Where the bare clone is, for reading objects without queueing behind writes.
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    pub async fn run<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Repository) -> Result<T> + Send + 'static,
    {
        let (reply, result) = oneshot::channel();
        self.jobs
            .send(Box::new(move |repo| {
                let _ = reply.send(f(repo));
            }))
            .map_err(|_| anyhow!("the repository worker stopped"))?;
        result
            .await
            .context("the repository worker dropped a job")?
    }
}

/// The bare clones of every workspace, opened on first use.
pub struct Repos {
    dir: PathBuf,
    /// Prefix a workspace's `owner/name` is appended to, e.g. `https://github.com/`.
    remote_base: String,
    open: Mutex<HashMap<Uuid, RepoHandle>>,
}

impl Repos {
    pub fn new(dir: PathBuf, remote_base: String) -> Arc<Self> {
        Arc::new(Self {
            dir,
            remote_base,
            open: Mutex::default(),
        })
    }

    pub async fn get(&self, workspace_id: Uuid, repo: &str) -> Result<RepoHandle> {
        if let Some(handle) = self.open.lock().unwrap().get(&workspace_id) {
            return Ok(handle.clone());
        }
        let path = self.dir.join(format!("{workspace_id}.git"));
        let url = format!("{}{repo}", self.remote_base);
        std::fs::create_dir_all(&self.dir)?;
        let opened = tokio::task::spawn_blocking(move || ops::open_or_clone(&path, &url)).await??;
        let mut open = self.open.lock().unwrap();
        // Another request may have opened it meanwhile; keep the first worker.
        Ok(open
            .entry(workspace_id)
            .or_insert_with(|| RepoHandle::spawn(opened))
            .clone())
    }
}
