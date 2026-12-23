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
    let (user_id, author) = (access.user.id.clone(), author(&access.user));
    let replacer = user_id.clone();
    // Runs after live edits are flushed, so the version check sees what was typed up to now.
    let (resolved, kept) = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<(Resolved, Option<Oid>, Option<Documents>)> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let file = path.clone();
                let editors = db::file_editors(&db, session_id, &path).await?;
                let (resolved, kept) = repo
                    .run(move |r| {
                        let seen = ops::Seen {
                            mine: &mine_version,
                            theirs: &theirs_version,
                        };
                        let resolved = ops::resolve(r, open, &file, keep, seen)?;
                        let Resolved::Done {
                            open: settled,
                            renamed,
                            main_path,
                        } = &resolved
                        else {
                            return Ok((resolved, None));
                        };
                        // What the session had: its file, or every file in its folder. Taking
                        // main's side can give it main's name.
                        let name_now =
                            |path: String| ops::name_after(renamed, &path).unwrap_or(path);
                        let files = ops::files_at(r, open.id, &file)?.into_iter();
                        let files: Vec<_> =
                            files.map(|(path, had)| (name_now(path), had)).collect();
                        let mut replaced = Vec::new();
                        for (path, had) in &files {
                            if ops::file_entry(r, settled.id, path)? != Some(*had) {
                                replaced.push(path.clone());
                            }
                        }
                        let side = ops::OurSide {
                            main: open.main,
                            path: name_now(file),
                            main_path: main_path.clone(),
                            files,
                            edited_by: editors.into_iter().map(|editor| editor.name).collect(),
                        };
                        let by = ops::By {
                            author: &author,
                            user: &replacer,
                        };
                        let kept = ops::keep_settled(r, session_id, side, &replaced, by, None)?;
                        Ok((resolved, (!replaced.is_empty()).then_some(kept)))
                    })
                    .await?;
                let mut renamed_now = None;
                if let Resolved::Done {
                    open: settled,
                    renamed,
                    ..
                } = &resolved
                {
                    let renamed = renamed.clone();
                    let now = open_commit::replace(&db, &repo, session_id, open, *settled, renamed)
                        .await?;
                    // Taking main's side can give the file main's name.
                    let path = ops::name_after(&now.documents, &path).unwrap_or(path);
                    renamed_now = Some(now.documents);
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
