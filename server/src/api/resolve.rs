//! Settling conflicts between a session and the default branch.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::post,
};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, bad, clean_path, ctx, files::MAX_FILE_BYTES, open_now, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    collab::Reset,
    db,
    git::ops::{self, Resolved},
    open_commit,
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

/// Settles a file changed both in the session and on the default branch.
async fn resolve(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<Resolve>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let path = clean_path(&request.path)?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let (db, branch) = (state.db.clone(), workspace.default_branch.clone());
    let Resolve {
        keep,
        mine_version,
        theirs_version,
        ..
    } = request;
    // Whoever puts the two sides together wrote the result.
    let wrote = matches!(keep, ops::Keep::Merged { .. });
    // Keeping the session's version replaces nothing in it.
    let replaces = !matches!(keep, ops::Keep::Mine);
    let user_id = access.user.id.clone();
    // Runs after live edits are flushed, so the version check sees what was typed up to now.
    let (resolved, kept) = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<(Resolved, Option<Uuid>)> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let file = path.clone();
                let renames = db::session_renames(&db, session_id).await?;
                let (resolved, before, mode, after, started_from, folder) = repo
                    .run(move |r| {
                        let ops::Open { base, id: tip, .. } = open;
                        // Where the session has a folder, taking the other side
                        // replaces every file in it.
                        let folder = if replaces {
                            ops::folder_files(r, tip, &file)?
                        } else {
                            Vec::new()
                        };
                        // Nothing to settle: taking a side would drop the other's
                        // changes that merge cleanly.
                        if !ops::is_conflicting(r, &branch, base, tip, &renames, &file)? {
                            return Ok((Resolved::Stale, None, 0, None, None, folder));
                        }
                        let name_before = ops::name_before(r, base, tip, &renames, &file)?;
                        let started_from = ops::started_from(r, base, &name_before)?;
                        let before = ops::read_file(r, tip, &file)?;
                        let mode = ops::mode_at(r, tip, &file)?;
                        let seen = ops::Seen {
                            mine: &mine_version,
                            theirs: &theirs_version,
                        };
                        let resolved =
                            ops::resolve(r, &branch, open, &file, &name_before, keep, Some(seen))?;
                        let after = match &resolved {
                            Resolved::Done(settled) => ops::read_file(r, settled.id, &file)?,
                            _ => None,
                        };
                        Ok((resolved, before, mode, after, started_from, folder))
                    })
                    .await?;
                let mut kept = None;
                if let Resolved::Done(settled) = resolved {
                    open_commit::replace(&db, &repo, session_id, open, settled).await?;
                    // The commit that takes this file records the session's side.
                    db::record_settled_conflict(
                        &db,
                        session_id,
                        &path,
                        before.as_deref(),
                        mode,
                        started_from.as_deref(),
                        &user_id,
                    )
                    .await?;
                    if wrote {
                        db::record_file_edit(&db, session_id, &path, &user_id).await?;
                    }
                    // What the session had is saved, as a restore does.
                    if let Some(before) = before.filter(|b| replaces && after.as_ref() != Some(b)) {
                        kept = Some(
                            db::save_version(&db, session_id, &path, &before, &user_id).await?,
                        );
                    }
                    for (file, content) in &folder {
                        db::save_version(&db, session_id, file, content, &user_id).await?;
                    }
                }
                Ok((resolved, kept))
            }
            .await;
            let reset = matches!(done, Ok((Resolved::Done(..), _))).then_some(Reset::Reconcile);
            (done, reset)
        })
        .await??;
    match resolved {
        Resolved::Done(..) => Ok(Json(json!({ "saved": kept }))),
        // The session view has the new versions to merge again.
        Resolved::Stale => Err(ApiError::Conflict(json!({
            "error": "the file changed since this was decided, or no longer conflicts; look again",
            "stale": true,
        }))),
        Resolved::Folder => Err(bad(
            "main has a folder with this name; rename the file, or take main's version",
        )),
        Resolved::NotText => Err(bad(
            "a deleted file, a link or one that isn't text can only be settled by keeping one side",
        )),
    }
}
