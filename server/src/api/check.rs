//! Finding what a commit would break, before it is made.

use std::collections::BTreeSet;

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, browse::uses_at, ctx, session};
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
            let open = ops::Open::read(r, open)?;
            // Compared on the default branch, which can have changes the session doesn't.
            let before = ops::branch_head(r, &branch)?;
            // Read first: the default branch can already have one side of a rename.
            let changed = ops::changed_files(r, open.base, open.id)?;
            let paths = ops::with_needed(request.paths, &changed, &renames);
            // As the commit does first.
            let (open, renamed) = open.onto(r, before, &BTreeSet::new())?;
            let changed = ops::changed_files(r, open.base, open.id)?;
            let paths: Vec<String> = paths
                .iter()
                .filter_map(|path| ops::name_after(&renamed, path))
                .filter(|path| changed.iter().any(|f| f.path == *path))
                .collect();
            let Ok(after) = ops::chosen(r, open, Some(&paths))? else {
                return Ok(None);
            };
            let after = ops::unpublished(r, before, &after)?;
            let moved: Vec<_> = ops::current_renames(&changed, &renames)
                .into_iter()
                .cloned()
                .collect();
            // An edit to a file the default branch renamed lands under its new name.
            let mut edited: Vec<String> = ops::changed_files(r, before, after)?
                .into_iter()
                .map(|f| f.path)
                .collect();
            edited.extend(paths.iter().cloned());
            Ok(Some((before, after, edited, moved, paths)))
        })
        .await?;
    let Some((before, after, edited, moved, paths)) = found else {
        return Ok(Json(process::Checked::default()));
    };
    // A deleted file is only used by what still names it, which the earlier uses tell.
    let uses = [
        uses_at(&state, &repo, before).await?,
        uses_at(&state, &repo, after).await?,
    ];
    let documents = repo
        .run(move |r| {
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
            Ok(documents)
        })
        .await?;
    let packages = state.packages.dir().to_owned();
    let timeout = state.config.typst_timeout;
    let checked = process::check(
        repo.path().to_owned(),
        packages,
        (before, after),
        documents,
        timeout,
    );
    Ok(Json(checked.await?))
}
