//! The sessions people edit a workspace in.
//!
//! A session's edits are in its open commit (`ops::Open`). Committing puts
//! them on the default branch as one commit by the person, and pushes it. A
//! session never ends: it goes on from there with no changes.

use anyhow::Context;
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::{ApiError, repo, session, written};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db::{self, EditSession},
    git::ops::{self, TreeEntry, UncommittedFile},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/sessions", post(start_session))
        .route("/api/w/{workspace}/sessions/{session}", get(show_session))
}

#[derive(Deserialize)]
struct NewSession {
    title: Option<String>,
}

/// Edit: joins the workspace's session, or starts one if there is none.
/// Two people pressing Edit at once land in the same session.
async fn start_session(
    State(state): State<AppState>,
    access: Access<Write>,
    Json(new): Json<NewSession>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    // One workspace, one session for now. Nothing else assumes it: the lock
    // only makes "is there one already?" and "start one" a single step.
    let mut lock = db::lock_sessions(&state.db, workspace.id).await?;
    if let Some(session) = db::sessions(&mut *lock, workspace.id).await?.first() {
        return Ok(Json(json!({ "id": session.id, "created": false })));
    }

    let repo = repo(&state, workspace).await?;
    let branch = workspace.default_branch.clone();
    let id = Uuid::new_v4();
    let token = repo.token().await?;
    let open = repo
        .run_remote(move |r| {
            let open = ops::Open::new(r, ops::fetch(r, &branch, &token)?)?;
            ops::keep_open(r, id, open.id)?;
            Ok(open)
        })
        .await?;

    let title = written(new.title).unwrap_or_else(|| format!("Edit {}", workspace.name));
    db::create_edit_session(
        &mut *lock,
        id,
        workspace.id,
        &title,
        open.id,
        &access.user.id,
    )
    .await?;
    lock.commit().await.map_err(anyhow::Error::from)?;
    Ok(Json(json!({ "id": id, "created": true })))
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct SessionView {
    #[serde(flatten)]
    session: EditSession,
    /// What the changes are counted against; stays the same while people only edit.
    base_commit: String,
    /// The default branch's commit that the changes are on, as last merged in.
    main_commit: String,
    files: Vec<SessionFile>,
    /// What committing would change on the default branch.
    changes: Vec<UncommittedFile>,
    /// Who made those changes, by name.
    edited_by: Vec<Editor>,
    /// Files also changed on the default branch that don't merge; they block
    /// committing them.
    conflicts: Vec<ConflictView>,
    /// Files that show a conflict, which block committing them too.
    unsettled: Vec<ops::Unsettled>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct SessionFile {
    id: Uuid,
    #[serde(flatten)]
    file: TreeEntry,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct Editor {
    id: String,
    name: String,
    avatar_url: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct ConflictView {
    #[serde(flatten)]
    conflict: ops::Conflict,
    /// Who in the session edited the file since it was last committed: whose
    /// lines `mine` holds. Not known line by line.
    edited_by: Vec<Editor>,
}

/// Who made the uncommitted changes to these files, or to all if `None`.
async fn editors_of(
    db: &PgPool,
    session_id: Uuid,
    files: Option<&[Uuid]>,
) -> Result<Vec<Editor>, ApiError> {
    let authors = db::authors_of(db, session_id, files).await?;
    let editors = authors.into_iter().map(|author| Editor {
        id: author.id,
        name: author.name,
        avatar_url: author.avatar_url,
    });
    Ok(editors.collect())
}

async fn show_session(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<SessionView>, ApiError> {
    let (session, repo, open) = session(&state, &access.workspace, session_id).await?;
    let (open, ids, files, changes, conflicts, unsettled) = repo
        .run(move |r| {
            let open = ops::Open::read(r, open)?;
            let ids = open.file_ids(r)?;
            let mut files = Vec::new();
            for file in ops::list_files(r, open.id)? {
                let id = ids.at(&file.path).context("a file without an id")?;
                files.push(SessionFile { id, file });
            }
            Ok((
                open,
                ids,
                files,
                ops::changes(r, open)?,
                ops::conflicts(r, open)?,
                ops::unsettled_files(r, open)?,
            ))
        })
        .await?;
    let edited_by = editors_of(&state.db, session.id, None).await?;
    let mut views = Vec::new();
    for conflict in conflicts {
        let file = ids.find(&conflict.path);
        let edited_by = editors_of(&state.db, session.id, Some(file.as_slice())).await?;
        views.push(ConflictView {
            conflict,
            edited_by,
        });
    }
    Ok(Json(SessionView {
        session,
        base_commit: open.base.to_string(),
        main_commit: open.main.to_string(),
        files,
        changes,
        edited_by,
        conflicts: views,
        unsettled,
    }))
}
