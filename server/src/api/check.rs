//! Finding what a commit would break, before it is made.

use std::collections::HashMap;

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, browse::uses_at, flushed};
use crate::{
    AppState,
    auth::perms::{Access, Write},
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
    let (repo, open) = flushed(&state, &access.workspace, session_id).await?;
    let branch = access.workspace.default_branch.clone();
    let found = repo
        .run(move |r| {
            let open = ops::Open::read(r, open)?;
            // Compared on the default branch, which can have changes the session doesn't.
            let before = ops::branch_head(r, &branch)?;
            // Read first: the default branch can already have some of it.
            let files = ops::Uncommitted::read(r, open)?;
            let chosen = request.paths.iter().filter_map(|path| files.ids.find(path));
            let mut chosen = files.with_needed(chosen.collect());
            // As the commit does first.
            let (open, _) = open.follow(r, session_id, before)?;
            let files = ops::Uncommitted::read(r, open)?;
            let changed = files.changed();
            chosen.retain(|id| changed.contains(id));
            let Ok(split) = ops::Split::new(r, open, Some(&chosen))? else {
                return Ok(None);
            };
            let after = split.unpublished(r)?;
            let names = chosen.iter().filter_map(|id| files.ids.names(*id));
            let moved: HashMap<String, String> = names
                .clone()
                .filter_map(|names| names.renamed())
                .map(|(from, to)| (to.to_owned(), from.to_owned()))
                .collect();
            // An edit to a file the default branch renamed lands under its new name.
            let mut edited: Vec<String> = ops::changed_files(r, before, after)?
                .into_iter()
                .map(|f| f.path)
                .collect();
            edited.extend(names.flat_map(|names| names.all().map(str::to_owned)));
            Ok(Some((before, after, edited, moved)))
        })
        .await?;
    let Some((before, after, edited, moved)) = found else {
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
                let was = moved.get(&path).unwrap_or(&path).clone();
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
