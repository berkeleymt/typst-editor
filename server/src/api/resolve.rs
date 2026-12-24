//! Settling conflicts between a session and the default branch.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::post,
};
use git2::Repository;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{
    ApiError,
    amend::{Amend, Amended, Settles, amend},
    bad, clean_path,
    files::MAX_FILE_BYTES,
    session,
};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    git::ops::{self, Open, Unresolved},
};

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/w/{workspace}/sessions/{session}/resolve",
        // As JSON, a text can take twice its size: a line break is two characters.
        post(resolve).layer(DefaultBodyLimit::max(2 * MAX_FILE_BYTES)),
    )
}

#[derive(Deserialize)]
struct Resolve {
    path: String,
    /// The versions the choice was made on, as the conflict was shown with.
    mine_version: String,
    theirs_version: String,
    #[serde(flatten)]
    keep: ops::Keep,
}

/// Settles a file changed both in the session and on the default branch, or one
/// with a revert that clashes with later edits.
async fn resolve(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<Resolve>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let path = clean_path(&request.path)?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let Resolve {
        keep,
        mine_version,
        theirs_version,
        ..
    } = request;
    let decide = move |r: &Repository, open: Open| {
        let seen = ops::Seen {
            mine: &mine_version,
            theirs: &theirs_version,
        };
        Ok(match ops::resolve(r, open, &path, keep, seen)? {
            Ok(resolved) => {
                let settles = match resolved.with {
                    ops::With::Main(main_path) => Some(Settles { path, main_path }),
                    ops::With::Revert => None,
                };
                let amend = Amend {
                    to: resolved.open,
                    renamed: resolved.renamed,
                    settles,
                };
                Ok(((), amend))
            }
            Err(why) => Err(why),
        })
    };
    // Whether both sides are still what was seen is asked here already.
    let resolved = amend(&state, (&session, &repo), &access.user, None, decide).await?;
    match resolved {
        Ok(((), amended)) => {
            let kept = match amended {
                Amended::Done(done) => done.kept.map(|commit| commit.to_string()),
                Amended::Unchanged | Amended::Changed(_) => None,
            };
            Ok(Json(json!({ "saved": kept })))
        }
        // The session view has the new versions to merge again.
        Err(Unresolved::Stale) => Err(ApiError::Conflict(json!({
            "error": "the file changed since this was decided, or no longer conflicts; look again",
            "stale": true,
        }))),
        Err(Unresolved::Folder) => Err(bad(
            "main has a folder with this name; rename the file, or take main's version",
        )),
        Err(Unresolved::InTheWay) => Err(bad(
            "newer files are where this one was; move them, or keep the session's version",
        )),
        Err(Unresolved::NotText) => Err(bad(
            "a deleted file, a link or one that isn't text can only be settled by keeping one side",
        )),
    }
}
