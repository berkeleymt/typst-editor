//! Settling conflicts between a session and the default branch.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::post,
};
use git2::Oid;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, ctx, files::MAX_FILE_BYTES, open_now, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    db,
    git::ops::{self, Documents, Resolved},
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
    let db = state.db.clone();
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
    let (user_id, author) = (access.user.id.clone(), author(&access.user));
    let replacer = user_id.clone();
    // Runs after live edits are flushed, so the version check sees what was typed up to now.
    let (resolved, kept) = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<(Resolved, Option<Oid>, Option<Documents>)> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let file = path.clone();
                let (resolved, before, mode, kept) = repo
                    .run(move |r| {
                        let tip = open.id;
                        let before = ops::read_file(r, tip, &file)?;
                        let mode = ops::mode_at(r, tip, &file)?;
                        let seen = ops::Seen {
                            mine: &mine_version,
                            theirs: &theirs_version,
                        };
                        let resolved = ops::resolve(r, open, &file, keep, seen)?;
                        let mut kept = None;
                        if let Resolved::Done {
                            open: settled,
                            renamed,
                            ..
                        } = &resolved
                            && replaces
                        {
                            // What the session had is kept, as a restore does: its file, or
                            // every file in its folder. Taking main's side can give it main's name.
                            let mut had = ops::files_at(r, tip, &file)?;
                            for (path, _) in &mut had {
                                *path = ops::name_after(renamed, path).unwrap_or(path.clone());
                            }
                            let settled = settled.id;
                            let mut replaced = Vec::new();
                            for (path, entry) in had {
                                if ops::file_entry(r, settled, &path)? != Some(entry) {
                                    replaced.push((path, entry));
                                }
                            }
                            let by = ops::By {
                                author: &author,
                                user: &replacer,
                            };
                            kept = ops::keep_replaced(r, session_id, open, replaced, by)?;
                        }
                        Ok((resolved, before, mode, kept))
                    })
                    .await?;
                let mut renamed_now = None;
                if let Resolved::Done {
                    open: settled,
                    renamed,
                    main_path,
                } = &resolved
                {
                    let renamed = renamed.clone();
                    let now = open_commit::replace(&db, &repo, session_id, open, *settled, renamed)
                        .await?;
                    // Taking main's side can give the file main's name.
                    let path = ops::name_after(&now.documents, &path).unwrap_or(path);
                    renamed_now = Some(now.documents);
                    // The commit that takes this file records the session's side.
                    db::record_settled_conflict(
                        &db,
                        session_id,
                        &path,
                        before.as_deref(),
                        mode,
                        (open.main, main_path.as_deref()),
                        &user_id,
                    )
                    .await?;
                    if wrote {
                        db::record_file_edit(&db, session_id, &path, &user_id).await?;
                    }
                }
                Ok((resolved, kept, renamed_now))
            }
            .await;
            match done {
                Ok((resolved, kept, renamed)) => (Ok((resolved, kept)), renamed),
                Err(e) => (Err(e), None),
            }
        })
        .await??;
    match resolved {
        Resolved::Done { .. } => Ok(Json(
            json!({ "saved": kept.map(|commit| commit.to_string()) }),
        )),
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
