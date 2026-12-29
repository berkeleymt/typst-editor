//! HTTP JSON routes. Thin: each one checks who is asking and calls into the other modules.

mod amend;
mod browse;
mod check;
mod commit;
mod documents;
mod drafts;
mod files;
mod github;
mod history;
mod idle;
mod live;
mod resolve;
mod restore;
mod sessions;
mod typst;
mod workspaces;

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use git2::{Oid, Repository};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    AppState,
    auth::{CurrentUser, perms::Workspace},
    collab::SessionCtx,
    db::{self, EditSession, User},
    git::{
        RepoHandle,
        ops::{self, Author, Open, RemoteError},
    },
    open_commit::Replaced,
};

pub use idle::commit_idle_files;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
        .route("/api/me", get(me))
        .merge(workspaces::routes())
        .merge(sessions::routes())
        .merge(files::routes())
        .merge(restore::routes())
        .merge(live::routes())
        .merge(check::routes())
        .merge(commit::routes())
        .merge(drafts::routes())
        .merge(resolve::routes())
        .merge(history::routes())
        .merge(browse::routes())
        .merge(documents::routes())
        .merge(typst::routes())
        .merge(github::routes())
}

async fn readyz(State(state): State<AppState>) -> Result<&'static str, ApiError> {
    sqlx::query("SELECT 1")
        .execute(&state.db)
        .await
        .map_err(anyhow::Error::from)?;
    Ok("ok")
}

async fn me(CurrentUser(user): CurrentUser) -> Json<db::User> {
    Json(user)
}

pub enum ApiError {
    Unauthorized,
    Forbidden,
    NotFound,
    /// The request can't be done as asked; the message is shown to the person.
    BadRequest(String),
    /// The request is fine but the current state rules it out; `details` says how.
    Conflict(serde_json::Value),
    /// The request was understood but its content can't be processed; `details` says why.
    Unprocessable(serde_json::Value),
    Internal(anyhow::Error),
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        Self::Internal(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                json!({ "error": "not signed in" }),
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                json!({ "error": "you don't have permission to do that" }),
            ),
            Self::NotFound => (StatusCode::NOT_FOUND, json!({ "error": "not found" })),
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, json!({ "error": message })),
            Self::Conflict(details) => (StatusCode::CONFLICT, details),
            Self::Unprocessable(details) => (StatusCode::UNPROCESSABLE_ENTITY, details),
            Self::Internal(e) => match e.chain().find_map(|cause| cause.downcast_ref()) {
                // The repository on the other end is the cause, and the person
                // can act on that: ask for access, look at branch protection, retry.
                Some(remote) => {
                    tracing::warn!("{e:#}");
                    let (kind, reason) = match remote {
                        RemoteError::Refused(reason) => ("refused", reason.clone()),
                        RemoteError::NoBranch(_) => ("no_branch", remote.to_string()),
                        RemoteError::Unreachable(reason) => ("unreachable", (*reason).to_owned()),
                    };
                    (
                        StatusCode::BAD_GATEWAY,
                        json!({ "error": remote.to_string(), "remote": kind, "reason": reason }),
                    )
                }
                None => {
                    tracing::error!("{e:#}");
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "something went wrong" }),
                    )
                }
            },
        };
        (status, Json(body)).into_response()
    }
}

async fn repo(state: &AppState, workspace: &Workspace) -> Result<RepoHandle, ApiError> {
    Ok(state.repos.get(workspace.id, &workspace.repo).await?)
}

/// A session of this workspace, its repository, and its open commit.
async fn session(
    state: &AppState,
    workspace: &Workspace,
    id: Uuid,
) -> Result<(EditSession, RepoHandle, Oid), ApiError> {
    let session = db::session(&state.db, workspace.id, id)
        .await?
        .ok_or(ApiError::NotFound)?;
    let open = session.open_commit.0;
    Ok((session, repo(state, workspace).await?, open))
}

/// A session's repository, and its open commit with all that was typed until now.
async fn flushed(
    state: &AppState,
    workspace: &Workspace,
    id: Uuid,
) -> Result<(RepoHandle, Oid), ApiError> {
    let (_, repo, _) = session(state, workspace, id).await?;
    state.collab.flush(&ctx(id, &repo)).await?;
    let open = db::open_commit(&state.db, id).await?;
    Ok((repo, open))
}

/// Runs `f` on the repository, for an `f` that can refuse what was asked.
async fn in_repo<T: Send + 'static>(
    repo: &RepoHandle,
    f: impl FnOnce(&Repository) -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    repo.run(move |r| Ok(f(r))).await?
}

/// Runs `job` on the session's open commit, which has what was typed until now,
/// while nothing else touches the session (see `Collab::exclusive`). It answers
/// with what it replaced the open commit with, if it did.
async fn exclusive<T, Fut>(
    state: &AppState,
    repo: &RepoHandle,
    session_id: Uuid,
    job: impl FnOnce(PgPool, RepoHandle, Open) -> Fut + Send + 'static,
) -> Result<T, ApiError>
where
    T: Send + 'static,
    Fut: Future<Output = Result<(T, Option<Replaced>), ApiError>> + Send + 'static,
{
    let ctx = ctx(session_id, repo);
    let (db, repo) = (state.db.clone(), repo.clone());
    let job = move || async move {
        let open = db::open_commit(&db, session_id).await?;
        let open = repo.run(move |r| Open::read(r, open)).await?;
        job(db, repo, open).await
    };
    state.collab.exclusive(&ctx, job).await
}

fn ctx(session_id: Uuid, repo: &RepoHandle) -> SessionCtx {
    SessionCtx {
        id: session_id,
        repo: repo.clone(),
    }
}

fn author(user: &User) -> Author {
    Author::new(
        &user.name,
        &email_or_placeholder(&user.id, user.email.clone()),
    )
}

fn email_or_placeholder(user_id: &str, email: Option<String>) -> String {
    email.unwrap_or_else(|| format!("{user_id}@users.noreply.id.berkeley.mt"))
}

fn bad(message: &str) -> ApiError {
    ApiError::BadRequest(message.to_owned())
}

/// Whether there are files at `path`, or in the way of one there, besides `file`.
fn has_others(r: &Repository, open: Open, path: &str, file: &str) -> anyhow::Result<bool> {
    let in_the_way = ops::in_the_way(r, open.id, path)?;
    Ok(in_the_way.iter().any(|(other, _)| other != file))
}

/// A path inside the repository: relative, no `.`/`..` parts, and not git's own files.
fn clean_path(path: &str) -> Result<String, ApiError> {
    let ok = !path.is_empty()
        && path.len() <= 1024
        && !path.contains(['\\', '\0'])
        && path.split('/').all(|part| {
            !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
        });
    if ok {
        Ok(path.to_owned())
    } else {
        Err(bad("that isn't a valid file path"))
    }
}

fn clean_paths(paths: &[String]) -> Result<Vec<String>, ApiError> {
    paths.iter().map(|path| clean_path(path)).collect()
}

/// What someone wrote, unless that is nothing.
fn written(text: Option<String>) -> Option<String> {
    let text = text?.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_repository() {
        for good in ["main.typ", "a/b/c.typ", "notes (old)/x y.typ", ".gitignore"] {
            assert!(clean_path(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "/etc/passwd",
            "a/../b",
            "./a",
            "a//b",
            "a/",
            ".git/config",
            "a/.GIT/x",
            "a\\b",
        ] {
            assert!(clean_path(bad).is_err(), "{bad}");
        }
    }
}
