//! The sessions people edit a workspace in.
//!
//! A session's edits live on a hidden ref (`refs/editor/sessions/<id>`) as
//! autosave commits. Committing squashes them onto the default branch as one
//! commit by the person, and pushes it.

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
};
use git2::Oid;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, ctx, repo, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db::{self, EditSession},
    git::ops::{self, ChangedFile, TreeEntry},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/sessions", post(start_session))
        .route(
            "/api/w/{workspace}/sessions/{session}",
            get(show_session).delete(discard_session),
        )
}

#[derive(Deserialize)]
struct NewSession {
    title: Option<String>,
}

/// Edit: joins the workspace's open session, or starts one if there is none.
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
    if let Some(open) = db::open_sessions(&mut *lock, workspace.id).await?.first() {
        return Ok(Json(json!({ "id": open.id, "created": false })));
    }

    let repo = repo(&state, workspace).await?;
    let branch = workspace.default_branch.clone();
    let id = Uuid::new_v4();
    let refname = ops::session_ref(&id.to_string());

    let base = {
        let refname = refname.clone();
        let token = repo.token().await?;
        repo.run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            let base = ops::branch_head(r, &branch)?;
            ops::set_ref(r, &refname, base, "start session")?;
            Ok(base)
        })
        .await?
    };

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
        &base.to_string(),
        &refname,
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
    let (mut session, repo, recorded) = session(&state, &access.workspace, session_id).await?;
    let refname = session.branch.clone();
    let branch = access.workspace.default_branch.clone();
    let renames = db::session_renames(&state.db, session.id).await?;
    let (base, files, changes, conflicts) = {
        let renames = renames.clone();
        repo.run(move |r| {
            let tip = ops::ref_head(r, &refname)?;
            let base = ops::session_base(r, recorded, tip)?;
            Ok((
                base,
                ops::list_files(r, tip)?,
                ops::with_renames(ops::changed_files(r, base, tip)?, &renames),
                ops::conflicts(r, &branch, base, tip, &renames)?,
            ))
        })
        .await?
    };
    session.base_commit = base.to_string();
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
        files,
        changes,
        conflicts: views,
        settled,
    }))
}

async fn discard_session(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let (ctx, db, session_id) = (ctx(&session, &repo), state.db.clone(), session.id);
    let (workspace_id, user_id) = (access.workspace.id, access.user.id.clone());
    // In a task of its own, so that it is seen through even if the request is
    // dropped: a closed session with people still in it would lose their edits.
    tokio::spawn(async move {
        // Not while a commit is under way, which needs the session until it is done.
        // If the latest edits can't be saved first, the session stays as it is.
        let closed = state
            .collab
            .exclusive(&ctx, move || async move {
                let closed: anyhow::Result<()> = async {
                    // As with one file, what is dropped can still be put back.
                    let session = db::open_session(&db, workspace_id, session_id)
                        .await?
                        .ok_or_else(|| anyhow::anyhow!("the session was closed"))?;
                    let base = Oid::from_str(&session.base_commit)?;
                    let renames = db::session_renames(&db, session_id).await?;
                    let refname = session.branch.clone();
                    let dropped = repo
                        .run(move |r| {
                            let tip = ops::ref_head(r, &refname)?;
                            let mut dropped = Vec::new();
                            let changed = ops::changed_files(r, base, tip)?;
                            for file in ops::with_renames(changed, &renames) {
                                if let Some(content) = ops::read_file(r, tip, &file.path)? {
                                    // A renamed file goes back to its old name.
                                    dropped.push((file.from.unwrap_or(file.path), content));
                                }
                            }
                            Ok(dropped)
                        })
                        .await?;
                    for (path, content) in &dropped {
                        db::save_version(&db, session_id, path, content, &user_id).await?;
                    }
                    db::close_session(&db, session_id).await?;
                    repo.run(move |r| ops::delete_ref(r, &session.branch)).await
                }
                .await;
                (closed, None)
            })
            .await?;
        // Cuts off whoever is connected; their browsers find the session gone.
        state.collab.close(session_id).await;
        closed
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(StatusCode::NO_CONTENT)
}
