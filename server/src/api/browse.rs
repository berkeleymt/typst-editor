//! Reading a whole version of the workspace: the default branch, a commit of it,
//! or a session as it is right now.

use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::get,
};
use git2::Oid;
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
};

/// How long opening the default branch waits to hear from the remote.
const BROWSE_FETCH: Duration = Duration::from_secs(5);

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/main", get(main_files))
        .route("/api/w/{workspace}/history/{commit}/files", get(files_at))
        .route("/api/w/{workspace}/history/{commit}/search", get(search_at))
        .route(
            "/api/w/{workspace}/history/{commit}/files/{*path}",
            get(read_file_at),
        )
        .route("/api/w/{workspace}/sessions/{session}/search", get(search))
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

/// A file as it was at a commit on the default branch.
async fn read_file_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit, path)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let path = clean_path(&path)?;
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let content = repo
        .run(move |r| ops::read_file(r, commit, &path))
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
}

/// Looks at the remote before showing the default branch. What is here is
/// shown if that fails or takes too long.
async fn fetch_to_browse(workspace: &Workspace, repo: &RepoHandle) {
    let fetched = async {
        let (branch, token) = (workspace.default_branch.clone(), repo.token().await?);
        repo.run_remote(move |r| ops::fetch(r, &branch, &token))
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
    if db::open_sessions(&state.db, workspace.id).await?.is_empty() {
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
        .run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            ops::branch_head(r, &branch)
        })
        .await?;
    Ok((repo, commit))
}

/// A commit of the default branch's history, by its id.
pub async fn commit_now(
    state: &AppState,
    workspace: &Workspace,
    commit: &str,
) -> Result<(RepoHandle, Oid), ApiError> {
    let commit = Oid::from_str(commit).map_err(|_| ApiError::NotFound)?;
    let (repo, head) = main_now(state, workspace).await?;
    // Only history, not whatever else the clone holds (sessions' autosaves).
    let known = repo
        .run(move |r| Ok(commit == head || r.graph_descendant_of(head, commit).unwrap_or(false)))
        .await?;
    if !known {
        return Err(ApiError::NotFound);
    }
    Ok((repo, commit))
}

/// The session as it is right now, edits not yet autosaved included.
pub async fn session_now(
    state: &AppState,
    workspace: &Workspace,
    session_id: Uuid,
) -> Result<(RepoHandle, Oid), ApiError> {
    let (session, repo, _) = session(state, workspace, session_id).await?;
    state.collab.flush(&ctx(&session, &repo)).await?;
    let refname = session.branch.clone();
    let commit = repo.run(move |r| ops::ref_head(r, &refname)).await?;
    Ok((repo, commit))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

/// Searches the session's text files as they are right now.
async fn search(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = session_now(&state, &access.workspace, session_id).await?;
    let hits = repo
        .run(move |r| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}

async fn search_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let hits = repo
        .run(move |r| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}
