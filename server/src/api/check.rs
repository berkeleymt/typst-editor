//! Finding what a commit would break, before it is made.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, ctx, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    db,
    git::ops,
    typst::process,
};

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/w/{workspace}/sessions/{session}/check", post(check))
}

#[derive(Deserialize)]
struct CheckRequest {
    /// The changed files that would be committed.
    paths: Vec<String>,
}

/// Finds the documents that a commit of the chosen files would break. Commits nothing.
async fn check(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<CheckRequest>,
) -> Result<Json<process::Checked>, ApiError> {
    let (live, repo, _) = session(&state, &access.workspace, session_id).await?;
    state.collab.flush(&ctx(&live, &repo)).await?;
    // Read after the flush: it, or a sync, may have replaced the open commit.
    let (live, repo, open) = session(&state, &access.workspace, session_id).await?;
    let branch = access.workspace.default_branch.clone();
    let renames = db::session_renames(&state.db, live.id).await?;
    let found = repo
        .run(move |r| {
            let mut open = ops::Open::read(r, open)?;
            // Compared on the default branch, which can have changes the session doesn't.
            let before = ops::branch_head(r, &branch)?;
            // Read first: the default branch can already have one side of a rename.
            let changed = ops::changed_files(r, open.base, open.id)?;
            let mut paths = ops::with_needed(request.paths, &changed, &renames);
            if ops::has_settled_changes(r, open.base, open.id, before)? {
                // As the commit does first.
                open = ops::follow(r, open, before)?;
            }
            let ops::Open { base, id: tip, .. } = open;
            let changed = ops::changed_files(r, base, tip)?;
            paths.retain(|p| changed.iter().any(|f| f.path == *p));
            let Some(chosen) = ops::select(r, base, tip, &paths)? else {
                return Ok(None);
            };
            let Some(after) = ops::preview_squash(r, before, base, chosen, &renames)? else {
                return Ok(None);
            };
            let moved = ops::current_renames(&changed, &renames);
            // An edit to a file the default branch renamed lands under its new name.
            let mut edited: Vec<String> = ops::changed_files(r, before, after)?
                .into_iter()
                .map(|f| f.path)
                .collect();
            edited.extend(paths.iter().cloned());
            // A deleted file is only used by what still names it, which the earlier uses tell.
            let uses = [ops::uses(r, before)?, ops::uses(r, after)?];
            let mut documents = Vec::new();
            for path in ops::reached(&uses, &edited) {
                if !path.ends_with(".typ") || ops::read_file(r, after, &path)?.is_none() {
                    continue;
                }
                let was = moved
                    .iter()
                    .find(|(_, to)| *to == path && paths.contains(to))
                    .map_or(&path, |(from, _)| from)
                    .clone();
                if ops::read_file(r, before, &was)?.is_some() {
                    documents.push(process::Document { path, was });
                }
            }
            Ok(Some(((before, after), documents)))
        })
        .await?;
    let Some((commits, documents)) = found else {
        return Ok(Json(process::Checked::default()));
    };
    let packages = state.packages.dir().to_owned();
    let timeout = state.config.typst_timeout;
    let checked = process::check(
        repo.path().to_owned(),
        packages,
        commits,
        documents,
        timeout,
    );
    Ok(Json(checked.await?))
}
