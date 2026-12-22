//! Git is the source of truth for every file. Each workspace has a bare clone
//! on disk, owned by one worker thread: libgit2 repositories aren't
//! thread-safe, and one writer at a time keeps ref updates simple.

pub mod github;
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
    /// `owner/name`, and the App to authenticate as, when the remote is GitHub.
    github: Option<(Arc<github::GithubApp>, Arc<str>)>,
}

impl RepoHandle {
    fn spawn(repo: Repository, github: Option<(Arc<github::GithubApp>, Arc<str>)>) -> Self {
        let path = Arc::new(repo.path().to_owned());
        let (jobs, queue) = mpsc::channel::<Job>();
        std::thread::spawn(move || {
            for job in queue {
                job(&repo);
            }
        });
        Self { jobs, path, github }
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
    github: Option<Arc<github::GithubApp>>,
    open: Mutex<HashMap<Uuid, RepoHandle>>,
}

impl Repos {
    pub fn new(
        dir: PathBuf,
        remote_base: String,
        github: Option<Arc<github::GithubApp>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            dir,
            remote_base,
            github,
            open: Mutex::default(),
        })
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
        let path = self.dir.join(format!("{workspace_id}.git"));
        let url = format!("{}{repo}", self.remote_base);
        std::fs::create_dir_all(&self.dir)?;
        let opened = tokio::task::spawn_blocking(move || ops::open_or_clone(&path, &url)).await??;
        let mut open = self.open.lock().unwrap();
        let github = self.github.clone().map(|app| (app, Arc::from(repo)));
        // Another request may have opened it meanwhile; keep the first worker.
        Ok(open
            .entry(workspace_id)
            .or_insert_with(|| RepoHandle::spawn(opened, github))
            .clone())
    }
}
