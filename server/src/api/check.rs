//! Finding what a commit would break, before it is made.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use git2::Oid;
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, browse::uses_at, flushed};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    git::{RepoHandle, ops},
    typst::process,
};

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/w/{workspace}/sessions/{session}/check", post(check))
}

#[derive(Deserialize)]
struct CheckRequest {
    /// The changed files that would be committed.
    files: BTreeSet<Uuid>,
}

/// Finds the documents that a commit of the chosen files would break. Commits nothing.
async fn check(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<CheckRequest>,
) -> Result<Json<process::Checked>, ApiError> {
    let (repo, open) = flushed(&state, &access.workspace, session_id).await?;
    let branch = &access.workspace.default_branch;
    let found = find(
        &state,
        &repo,
        branch,
        session_id,
        open,
        request.files,
        false,
    )
    .await?;
    Ok(Json(found.checked))
}

/// What a commit of some files would do.
#[derive(Default)]
pub(super) struct Found {
    pub checked: process::Checked,
    /// What uses what, before the commit and after.
    pub uses: [ops::Uses; 2],
    /// The files that would be committed, with all their names.
    pub files: BTreeMap<Uuid, Vec<String>>,
}

/// Finds the documents that a commit of these files of `open` would break. If
/// `must_compile`, that is also each of these files that doesn't compile, even
/// one that is new or didn't compile before.
pub(super) async fn find(
    state: &AppState,
    repo: &RepoHandle,
    branch: &str,
    session_id: Uuid,
    open: Oid,
    chosen: BTreeSet<Uuid>,
    must_compile: bool,
) -> Result<Found, ApiError> {
    let branch = branch.to_owned();
    let found = repo
        .run(move |r| {
            let open = ops::Open::read(r, open)?;
            // Compared on the default branch, which can have changes the session doesn't.
            let before = ops::branch_head(r, &branch)?;
            // Read first: the default branch can already have some of it.
            let files = ops::Uncommitted::read(r, open)?;
            let mut chosen = files.with_needed(chosen);
            // As the commit does first.
            let (open, _) = open.follow(r, session_id, before)?;
            let files = ops::Uncommitted::read(r, open)?;
            let changed = files.changed();
            chosen.retain(|id| changed.contains(id));
            let Ok(split) = ops::Split::new(r, open, Some(&chosen))? else {
                return Ok(None);
            };
            let after = split.unpublished(r)?;
            let names = chosen
                .iter()
                .filter_map(|id| Some((*id, files.ids.names(*id)?)));
            let moved: HashMap<String, String> = names
                .clone()
                .filter_map(|(_, names)| names.renamed())
                .map(|(from, to)| (to.to_owned(), from.to_owned()))
                .collect();
            // An edit to a file the default branch renamed lands under its new name.
            let mut edited: Vec<String> = ops::changed_files(r, before, after)?
                .into_iter()
                .map(|f| f.path)
                .collect();
            let chosen: BTreeMap<Uuid, Vec<String>> = names
                .map(|(id, names)| (id, names.all().map(str::to_owned).collect()))
                .collect();
            edited.extend(chosen.values().flatten().cloned());
            Ok(Some((before, after, edited, moved, chosen)))
        })
        .await?;
    let Some((before, after, edited, moved, files)) = found else {
        return Ok(Found::default());
    };
    // A deleted file is only used by what still names it, which the earlier uses tell.
    let uses = [
        uses_at(state, repo, before).await?,
        uses_at(state, repo, after).await?,
    ];
    let reached = ops::reached(&uses, &edited);
    let own: BTreeSet<String> = files.values().flatten().cloned().collect();
    let documents = repo
        .run(move |r| {
            let mut documents = Vec::new();
            // The files themselves first, in case there isn't time for all.
            let (own, others): (Vec<_>, Vec<_>) = reached
                .into_iter()
                .partition(|path| must_compile && own.contains(path));
            for path in &own {
                if path.ends_with(".typ") && ops::read_file(r, after, path)?.is_some() {
                    let path = path.clone();
                    documents.push(process::Document { path, was: None });
                }
            }
            for path in others {
                if !path.ends_with(".typ") || ops::read_file(r, after, &path)?.is_none() {
                    continue;
                }
                let was = moved.get(&path).unwrap_or(&path).clone();
                if ops::read_file(r, before, &was)?.is_some() {
                    documents.push(process::Document {
                        path,
                        was: Some(was),
                    });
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
    Ok(Found {
        checked: checked.await?,
        uses,
        files,
    })
}
