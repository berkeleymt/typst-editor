//! The sessions people edit a workspace in.
//!
//! A session's edits are in its open commit (`ops::Open`). Committing puts
//! them on the default branch as one commit by the person, and pushes it. A
//! session never ends: it goes on from there with no changes.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, repo, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db::{self, EditSession},
    git::ops::{self, ChangedFile, TreeEntry},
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
            ops::fetch(r, &branch, &token)?;
            let open = ops::Open::new(r, ops::branch_head(r, &branch)?)?;
            ops::keep_open(r, id, open.id)?;
            Ok(open)
        })
        .await?;

    let title = new
        .title
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| format!("Edit {}", workspace.name));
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
    files: Vec<TreeEntry>,
    /// What committing would change on the default branch.
    changes: Vec<ChangedFile>,
    /// Files also changed on the default branch that don't merge; they block
    /// committing them.
    conflicts: Vec<ConflictView>,
    /// Files whose conflict was settled and that haven't been committed since.
    /// They can be committed even when they are no longer in `changes` (the
    /// default branch's version was taken): the commit records both sides.
    settled: Vec<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct ConflictView {
    #[serde(flatten)]
    conflict: ops::Conflict,
    /// Who in the session edited the file since it was last committed, latest
    /// first: whose lines `mine` holds. Not known line by line.
    edited_by: Vec<db::FileEditor>,
}

async fn show_session(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<SessionView>, ApiError> {
    let (session, repo, open) = session(&state, &access.workspace, session_id).await?;
    let branch = access.workspace.default_branch.clone();
    let renames = db::session_renames(&state.db, session.id).await?;
    let (open, files, changes, conflicts) = {
        let renames = renames.clone();
        repo.run(move |r| {
            let open = ops::Open::read(r, open)?;
            let ops::Open { base, id: tip, .. } = open;
            Ok((
                open,
                ops::list_files(r, tip)?,
                ops::with_renames(ops::changed_files(r, base, tip)?, &renames),
                ops::conflicts(r, &branch, base, tip, &renames)?,
            ))
        })
        .await?
    };
    let mut views = Vec::new();
    for conflict in conflicts {
        // A renamed file's edits are recorded under its new name.
        let mut edited_by = db::file_editors(&state.db, session.id, &conflict.path)
            .await?
            .1;
        for (_, to) in renames.iter().filter(|(from, _)| *from == conflict.path) {
            edited_by.extend(db::file_editors(&state.db, session.id, to).await?.1);
        }
        views.push(ConflictView {
            conflict,
            edited_by,
        });
    }
    let settled = db::settled_conflicts(&state.db, session.id)
        .await?
        .into_iter()
        .map(|file| file.path)
        .collect();
    Ok(Json(SessionView {
        session,
        base_commit: open.base.to_string(),
        main_commit: open.main.to_string(),
        files,
        changes,
        conflicts: views,
        settled,
    }))
}
