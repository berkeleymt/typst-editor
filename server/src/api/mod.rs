//! HTTP JSON routes. Thin: each one checks who is asking and calls into the other modules.

mod github;
mod typst;
mod workspaces;

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;

use crate::{AppState, auth::CurrentUser, db, git::ops::RemoteError};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
        .route("/api/me", get(me))
        .merge(workspaces::routes())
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
                        RemoteError::Refused(reason) => ("refused", reason.as_str()),
                        RemoteError::Unreachable(reason) => ("unreachable", *reason),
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
