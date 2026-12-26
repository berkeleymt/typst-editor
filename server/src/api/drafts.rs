//! Drafting the description of a commit.

use std::collections::BTreeSet;

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::post,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ApiError, ctx, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    db,
    git::ops,
};

/// How much of the changes a commit description is drafted from.
const MAX_DRAFT_BYTES: usize = 24 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/w/{workspace}/sessions/{session}/draft",
            post(draft_description),
        )
        .route("/api/w/{workspace}/sessions/{session}/save", post(save))
}

#[derive(Deserialize)]
struct DraftRequest {
    /// The changed files that would be committed.
    paths: Vec<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct DraftedDescription {
    /// `null` if there is no draft: the workspace has them off, or the model
    /// didn't answer in time.
    text: Option<String>,
}

/// Writes everyone's live edits to the session's open commit now, instead of at
/// the next autosave, and lets them be described at once.
async fn save(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    state.collab.flush(&ctx(session_id, &repo)).await?;
    if let Some(drafter) = &state.drafter {
        drafter.hurry(session_id);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Drafts the description of a commit of the chosen files as last saved.
/// Browsers ask after every autosave, so this doesn't save anything itself,
/// and waits while the same files were described too recently.
async fn draft_description(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(mut request): Json<DraftRequest>,
) -> Result<Json<DraftedDescription>, ApiError> {
    let none = Json(DraftedDescription { text: None });
    let Some(drafter) = &state.drafter else {
        return Ok(none);
    };
    request.paths.sort();
    let mut hurried = drafter.hurried();
    loop {
        hurried.mark_unchanged();
        let changes = changes_to_describe(&state, &access, session_id, &request.paths).await?;
        // Asked right before sending: an admin may have turned drafts off meanwhile.
        if changes.is_empty() || !db::draft_descriptions(&state.db, access.workspace.id).await? {
            return Ok(none);
        }
        match drafter.describe(session_id, &request.paths, changes) {
            Ok(draft) => return Ok(Json(DraftedDescription { text: draft.await })),
            // By then there may be newer changes, so they are read again.
            Err(turn) => {
                let _ = tokio::time::timeout_at(turn, hurried.changed()).await;
            }
        }
    }
}

async fn changes_to_describe(
    state: &AppState,
    access: &Access<Write>,
    session_id: Uuid,
    paths: &[String],
) -> Result<String, ApiError> {
    let paths = paths.to_vec();
    let (_, repo, open) = session(state, &access.workspace, session_id).await?;
    Ok(repo
        .run(move |r| {
            let open = ops::Open::read(r, open)?;
            let ops::Open { base, id: tip, .. } = open;
            let files = ops::Uncommitted::read(r, open)?;
            let ids: BTreeSet<Uuid> = paths.iter().filter_map(|p| files.ids.find(p)).collect();
            let ids = files.with_needed(ids);
            // Settled by taking the default branch's version, so there is no change to show.
            let taken = match ops::Split::new(r, open, Some(&ids))? {
                Ok(split) => split.settled(r, session_id)?,
                Err(_) => Vec::new(),
            };
            let mut taken: Vec<String> = taken.into_iter().map(|side| side.path).collect();
            let changed = files.list();
            taken.retain(|path| !changed.iter().any(|f| f.file.path == *path));
            let chosen = changed.into_iter();
            let chosen = chosen.filter(|f| f.id.is_some_and(|id| ids.contains(&id)));
            let chosen: Vec<_> = chosen.map(|f| f.file).collect();
            let mut text = ops::describe_changes(r, base, tip, &chosen, MAX_DRAFT_BYTES)?;
            for path in taken {
                text.push_str(&format!(
                    "Settled a conflict in {path} by keeping the default branch's version\n"
                ));
            }
            Ok(text)
        })
        .await?)
}
