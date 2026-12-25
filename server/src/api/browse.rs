//! Reading a whole version of the workspace: the default branch, a commit of it,
//! or a session as it is right now.

use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::get,
};
use git2::{Oid, Repository};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ApiError, clean_path, ctx, repo, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Workspace},
    db,
    git::{
        RepoHandle,
        ops::{self, TreeEntry},
    },
    typst::process,
};

/// How long opening the default branch waits to hear from the remote.
const BROWSE_FETCH: Duration = Duration::from_secs(5);

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/main", get(main_files))
        .route("/api/w/{workspace}/history/{commit}/files", get(files_at))
        .route("/api/w/{workspace}/history/{commit}/search", get(search))
        .route("/api/w/{workspace}/history/{commit}/matches", get(matches))
        .route("/api/w/{workspace}/history/{commit}/uses", get(uses))
        .route(
            "/api/w/{workspace}/history/{commit}/files/{*path}",
            get(read_file_at),
        )
        .route("/api/w/{workspace}/sessions/{session}/search", get(search))
        .route(
            "/api/w/{workspace}/sessions/{session}/matches",
            get(matches),
        )
        .route("/api/w/{workspace}/sessions/{session}/uses", get(uses))
}

/// The default branch, for browsing without a session.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct MainView {
    /// The commit these files are at; file contents are read from
    /// `history/{commit}/files/{path}`.
    commit: String,
    files: Vec<TreeEntry>,
}

/// The files on the default branch, after checking the remote for new commits.
async fn main_files(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<MainView>, ApiError> {
    let repo = repo(&state, &access.workspace).await?;
    let branch = access.workspace.default_branch.clone();
    fetch_to_browse(&access.workspace, &repo).await;
    let (commit, files) = repo
        .run(move |r| {
            let head = ops::branch_head(r, &branch)?;
            Ok((head, ops::list_files(r, head)?))
        })
        .await?;
    Ok(Json(MainView {
        commit: commit.to_string(),
        files,
    }))
}

/// The workspace as it was at a commit: the same as `main_files`, back then.
async fn files_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
) -> Result<Json<MainView>, ApiError> {
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let files = repo.run(move |r| ops::list_files(r, commit)).await?;
    Ok(Json(MainView {
        commit: commit.to_string(),
        files,
    }))
}

/// A file as it was at a commit of a branch, or when something replaced it.
async fn read_file_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit, path)): Path<(String, String, String)>,
) -> Result<Vec<u8>, ApiError> {
    let path = clean_path(&path)?;
    let replaced = replaced_now(&state, &access.workspace, &commit).await?;
    let (repo, commit) = match replaced.filter(|(_, replaced)| replaced.has(&path)) {
        Some((repo, replaced)) => (repo, replaced.commit),
        None => commit_now(&state, &access.workspace, &commit).await?,
    };
    repo.run(move |r| ops::read_file(r, commit, &path))
        .await?
        .ok_or(ApiError::NotFound)
}

/// Looks at the remote before showing the default branch. What is here is
/// shown if that fails or takes too long.
async fn fetch_to_browse(workspace: &Workspace, repo: &RepoHandle) {
    let fetched = async {
        let (branch, token) = (workspace.default_branch.clone(), repo.token().await?);
        repo.run_remote(move |r| {
            // The others can still be there when the default branch isn't.
            let main = ops::fetch(r, &branch, &token);
            ops::fetch_others(r, &branch, &token)?;
            main.map(drop)
        })
        .await
    };
    match tokio::time::timeout(BROWSE_FETCH, fetched).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!("fetching before browsing: {e:#}"),
        Err(_) => tracing::warn!("fetching before browsing takes too long"),
    }
}

/// The default branch with pushes made outside the editor. An open session
/// has it kept up to date in the background; without one, nothing else looks
/// at the remote.
pub async fn main_fetched(
    state: &AppState,
    workspace: &Workspace,
) -> Result<(RepoHandle, Oid), ApiError> {
    if db::sessions(&state.db, workspace.id).await?.is_empty() {
        fetch_to_browse(workspace, &repo(state, workspace).await?).await;
    }
    main_now(state, workspace).await
}

/// The default branch as this server last saw it; fetched first if this
/// server has never seen it.
pub async fn main_now(
    state: &AppState,
    workspace: &Workspace,
) -> Result<(RepoHandle, Oid), ApiError> {
    let repo = repo(state, workspace).await?;
    let branch = workspace.default_branch.clone();
    let known = {
        let branch = branch.clone();
        repo.run(move |r| Ok(ops::branch_head(r, &branch).ok()))
            .await?
    };
    if let Some(head) = known {
        return Ok((repo, head));
    }
    let token = repo.token().await?;
    let commit = repo
        .run_remote(move |r| ops::fetch(r, &branch, &token))
        .await?;
    Ok((repo, commit))
}

/// Whether `commit` is in the history of the branch at `head`, and not something
/// else the clone holds, like a session's autosave.
pub fn in_history(repo: &Repository, head: Oid, commit: Oid) -> bool {
    commit == head || repo.graph_descendant_of(head, commit).unwrap_or(false)
}

/// The workspace's sessions, which files are kept from when something replaces them.
pub async fn session_ids(state: &AppState, workspace: &Workspace) -> Result<Vec<Uuid>, ApiError> {
    let sessions = db::sessions(&state.db, workspace.id).await?;
    Ok(sessions.into_iter().map(|session| session.id).collect())
}

/// Files that something replaced, by the commit that has them or, for a link from
/// before they were commits, the id they had. Only those files of the commit
/// are for people to read (see `Replaced::entry`).
pub async fn replaced_now(
    state: &AppState,
    workspace: &Workspace,
    id: &str,
) -> Result<Option<(RepoHandle, Arc<ops::Replaced>)>, ApiError> {
    let repo = repo(state, workspace).await?;
    let sessions = session_ids(state, workspace).await?;
    let replaced = match (Oid::from_str(id), Uuid::parse_str(id)) {
        (Ok(commit), _) => {
            let replaced = repo.run(move |r| ops::replaced(r, &sessions, commit));
            replaced.await?.map(Arc::new)
        }
        (_, Ok(id)) => {
            let all = repo.read_history(ops::all_replaced);
            let mut all = all.await?.into_iter();
            all.find(|replaced| replaced.saved_version == Some(id))
        }
        _ => None,
    };
    Ok(replaced.map(|replaced| (repo, replaced)))
}

/// A commit of a branch's history, by its id or the start of it.
pub async fn commit_now(
    state: &AppState,
    workspace: &Workspace,
    commit: &str,
) -> Result<(RepoHandle, Oid), ApiError> {
    let id = commit.to_owned();
    let (repo, head) = main_now(state, workspace).await?;
    let commit = repo
        .run(move |r| Ok(r.find_commit_by_prefix(&id).ok().map(|commit| commit.id())))
        .await?
        .ok_or(ApiError::NotFound)?;
    let known = repo
        .run(move |r| {
            let mut others = ops::other_branches(r)?.into_iter();
            Ok(in_history(r, head, commit) || others.any(|(_, at)| in_history(r, at, commit)))
        })
        .await?;
    if !known {
        return Err(ApiError::NotFound);
    }
    Ok((repo, commit))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

/// The version of the workspace that a route under `history/{commit}` or
/// `sessions/{session}` is about.
#[derive(Deserialize)]
pub struct Version {
    commit: Option<String>,
    session: Option<Uuid>,
}

impl Version {
    /// Its files as a commit: a session's as they are right now, edits not yet
    /// autosaved included.
    pub async fn files(
        self,
        state: &AppState,
        workspace: &Workspace,
    ) -> Result<(RepoHandle, Oid), ApiError> {
        let Some(id) = self.session else {
            return commit_now(state, workspace, &self.commit.unwrap_or_default()).await;
        };
        let (session, repo, _) = session(state, workspace, id).await?;
        state.collab.flush(&ctx(&session, &repo)).await?;
        let commit = db::open_commit(&state.db, session.id).await?;
        Ok((repo, commit))
    }
}

/// Searches the text files.
async fn search(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = version.files(&state, &access.workspace).await?;
    let hits = repo
        .read_history(move |r, _| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}

#[derive(Deserialize)]
struct MatchesQuery {
    q: String,
    #[serde(default)]
    case: bool,
    #[serde(default)]
    word: bool,
}

/// Which text files have some words, and how often.
async fn matches(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Query(query): Query<MatchesQuery>,
) -> Result<Json<Vec<ops::FileMatches>>, ApiError> {
    let words = ops::Words::new(query.q.trim(), query.case, query.word);
    let (repo, commit) = version.files(&state, &access.workspace).await?;
    let found = repo
        .read_history(move |r, _| ops::matches(r, commit, &words))
        .await?;
    Ok(Json(found))
}

/// Which files each Typst file uses.
async fn uses(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
) -> Result<Json<ops::Uses>, ApiError> {
    let (repo, commit) = version.files(&state, &access.workspace).await?;
    Ok(Json(uses_at(&state, &repo, commit).await?))
}

/// Which files each Typst file uses at `commit`.
pub async fn uses_at(
    state: &AppState,
    repo: &RepoHandle,
    commit: Oid,
) -> Result<ops::Uses, ApiError> {
    let files = repo.run(move |r| ops::list_files(r, commit)).await?;
    let typst = files.into_iter().map(|f| f.path);
    let strings = process::strings(
        repo.path().to_owned(),
        state.packages.dir().to_owned(),
        commit,
        typst.filter(|path| path.ends_with(".typ")).collect(),
        state.config.typst_timeout,
    )
    .await?;
    Ok(repo.run(move |r| ops::uses(r, commit, &strings)).await?)
}
