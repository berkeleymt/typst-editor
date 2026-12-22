//! Drafting the description of a commit.

use axum::{
    Json, Router,
    extract::{Path, State},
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
    Router::new().route(
        "/api/w/{workspace}/sessions/{session}/draft",
        post(draft_description),
    )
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

/// Drafts the description of a commit of the chosen files. Commits nothing.
async fn draft_description(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<DraftRequest>,
) -> Result<Json<DraftedDescription>, ApiError> {
    let none = Json(DraftedDescription { text: None });
    let (live, repo, _) = session(&state, &access.workspace, session_id).await?;
    let Some(drafter) = state
        .drafter
        .as_ref()
        .filter(|_| access.workspace.draft_descriptions)
    else {
        return Ok(none);
    };

    state.collab.flush(&ctx(&live, &repo)).await?;
    // Read after the flush: a sync may have moved the base.
    let (live, repo, recorded) = session(&state, &access.workspace, session_id).await?;
    let renames = db::session_renames(&state.db, live.id).await?;
    let settled = db::settled_conflicts(&state.db, live.id).await?;
    let changes = repo
        .run(move |r| {
            let tip = ops::ref_head(r, &live.branch)?;
            let base = ops::session_base(r, recorded, tip)?;
            let changed = ops::changed_files(r, base, tip)?;
            let paths = ops::with_both_sides(request.paths, &changed, &renames);
            // Settled by taking the default branch's version, so there is no change to show.
            let taken: Vec<String> = settled
                .into_iter()
                .map(|f| f.path)
                .filter(|p| paths.contains(p) && !changed.iter().any(|f| f.path == *p))
                .collect();
            let mut chosen = ops::with_renames(changed, &renames);
            chosen.retain(|f| paths.contains(&f.path));
            let mut text = ops::describe_changes(r, base, tip, &chosen, MAX_DRAFT_BYTES)?;
            for path in taken {
                text.push_str(&format!(
                    "Settled a conflict in {path} by keeping the default branch's version\n"
                ));
            }
            Ok(text)
        })
        .await?;
    // Asked again right before sending: an admin may have turned drafts off meanwhile.
    if changes.is_empty() || !db::draft_descriptions(&state.db, access.workspace.id).await? {
        return Ok(none);
    }
    Ok(Json(DraftedDescription {
        text: drafter.describe(&changes).await,
    }))
}
