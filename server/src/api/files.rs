//! A session's files, one at a time.

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, ctx, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    collab::Reset,
    db,
    git::{
        RepoHandle,
        ops::{self, Change},
    },
};

/// Uploads (images, fonts) go through the same route as text.
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/w/{workspace}/sessions/{session}/files/{*path}",
            get(read_file)
                .put(write_file)
                .delete(delete_file)
                .layer(DefaultBodyLimit::max(MAX_FILE_BYTES)),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/base/{*path}",
            get(read_base_file),
        )
        .route("/api/w/{workspace}/sessions/{session}/rename", post(rename))
        .route(
            "/api/w/{workspace}/sessions/{session}/duplicate",
            post(duplicate),
        )
}

/// A request about one file.
#[derive(Deserialize)]
pub struct FileQuery {
    pub path: String,
}

async fn read_file(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<Response, ApiError> {
    let path = clean_path(&path)?;
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let content = repo
        .run(move |r| ops::read_file(r, ops::ref_head(r, &session.branch)?, &path))
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
}

/// A file as it was before the session changed it: what the session's changes
/// are counted against, also when the default branch has moved on.
async fn read_base_file(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<Response, ApiError> {
    let path = clean_path(&path)?;
    let (session, repo, recorded) = session(&state, &access.workspace, session_id).await?;
    let content = repo
        .run(move |r| {
            let tip = ops::ref_head(r, &session.branch)?;
            ops::read_file(r, ops::session_base(r, recorded, tip)?, &path)
        })
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
}

async fn write_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
    content: Bytes,
) -> Result<StatusCode, ApiError> {
    let path = clean_path(&path)?;
    let change = Change::Put {
        path,
        content: content.to_vec(),
    };
    autosave(&state, &access, session_id, change, Vec::new()).await
}

async fn delete_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<StatusCode, ApiError> {
    let path = clean_path(&path)?;
    let change = Change::Delete { path };
    autosave(&state, &access, session_id, change, Vec::new()).await
}

#[derive(Deserialize)]
struct Rename {
    from: String,
    to: String,
}

/// Renames or moves a file or a whole folder.
async fn rename(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(rename): Json<Rename>,
) -> Result<StatusCode, ApiError> {
    let (from, to) = (clean_path(&rename.from)?, clean_path(&rename.to)?);
    // The files that move: `from` itself, or everything in it if it is a folder.
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let moved: Vec<(String, String)> = {
        let (refname, from, to) = (session.branch.clone(), from.clone(), to.clone());
        repo.run(move |r| {
            let folder = format!("{from}/");
            Ok(ops::list_files(r, ops::ref_head(r, &refname)?)?
                .into_iter()
                .filter(|f| f.path == from || f.path.starts_with(&folder))
                .map(|f| {
                    let now = format!("{to}{}", &f.path[from.len()..]);
                    (f.path, now)
                })
                .collect())
        })
        .await?
    };
    let change = Change::Rename { from, to };
    let done = autosave(&state, &access, session_id, change, moved.clone()).await?;
    db::move_file_edits(&state.db, session.id, &moved).await?;
    // Moving a file is a change to it, whoever typed in it before.
    let by = std::slice::from_ref(&access.user.id);
    for (_, now) in &moved {
        db::record_file_edits(&state.db, session.id, now, by).await?;
    }
    Ok(done)
}

/// Copies a file beside itself, and answers with the copy's path.
async fn duplicate(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<FileQuery>,
) -> Result<Json<String>, ApiError> {
    let path = clean_path(&request.path)?;
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let (ctx, refname) = (ctx(&session, &repo), session.branch.clone());
    let author = author(&access.user);
    let copy = state
        .collab
        .exclusive(&ctx, move || async move {
            let done = repo
                .run(move |r| ops::duplicate_file(r, &refname, &path, &author))
                .await;
            let reset = match &done {
                Ok(Some(copy)) => Some(Reset::Paths(vec![copy.clone()])),
                _ => None,
            };
            (done, reset)
        })
        .await??
        .ok_or(ApiError::NotFound)?;
    db::record_edit(&state.db, session.id).await?;
    let by = std::slice::from_ref(&access.user.id);
    db::record_file_edits(&state.db, session.id, &copy, by).await?;
    Ok(Json(copy))
}

/// Records that `user_id` deleted `path`, which ends any rename to it.
async fn record_deletion(
    db: &sqlx::PgPool,
    repo: &RepoHandle,
    refname: String,
    session_id: Uuid,
    path: &str,
    user_id: &str,
) -> anyhow::Result<()> {
    let by = [user_id.to_owned()];
    db::record_file_edits(db, session_id, path, &by).await?;
    // A file deleted after being renamed in the session shows up as its old
    // name deleted, so that is where its editors are credited. Not if the old
    // name is a file again: that one is someone else's.
    let renames = db::session_renames(db, session_id).await?;
    if let Some((from, _)) = renames.into_iter().find(|(_, to)| to == path) {
        let old_name = from.clone();
        let old_name_free = repo
            .run(move |r| Ok(ops::read_file(r, ops::ref_head(r, &refname)?, &old_name)?.is_none()))
            .await?;
        if old_name_free {
            db::merge_file_edits(db, session_id, path, &from).await?;
        }
    }
    db::forget_renames_to(db, session_id, path).await
}

/// Writes one file operation to the session's ref as an autosave commit.
/// Text is edited live instead; this is for new files, uploads, moves and deletes.
async fn autosave(
    state: &AppState,
    access: &Access<Write>,
    session_id: Uuid,
    change: Change,
    moved: Vec<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let (session, repo, _) = session(state, &access.workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    // The file whose change this person made; moves and deletes record their own.
    let put = match &change {
        Change::Put { path, .. } => Some(path.clone()),
        Change::Delete { .. } | Change::Rename { .. } => None,
    };
    let reset = match &change {
        Change::Put { path, .. } | Change::Delete { path } => Reset::Paths(vec![path.clone()]),
        Change::Rename { from, to } => Reset::Moved {
            from: from.clone(),
            to: to.clone(),
        },
    };
    let author = author(&access.user);
    let refname = session.branch.clone();
    let deleted = match &change {
        Change::Delete { path } => Some(path.clone()),
        _ => None,
    };
    let (db, user_id, tip) = (state.db.clone(), access.user.id.clone(), refname.clone());
    // Live edits go to git first, so a move carries them along; afterwards the
    // live documents follow what git has: moved with the file, or brought in
    // line with its new content.
    let (done, recorded) = state
        .collab
        .exclusive(&ctx, move || async move {
            let done = repo
                .run(move |r| ops::commit_changes(r, &refname, &[change], &author, ops::AUTOSAVE))
                .await;
            let reset = done.is_ok().then_some(reset);
            // Along with the change itself, so that a file moved to a name that
            // just became free isn't taken for the one deleted there.
            let recorded = match (&done, deleted) {
                (Err(_), _) => Ok(()),
                (Ok(_), Some(path)) => {
                    record_deletion(&db, &repo, tip, session_id, &path, &user_id).await
                }
                (Ok(_), None) => db::record_renames(&db, session_id, &moved).await,
            };
            ((done, recorded), reset)
        })
        .await?;
    // The only ways this fails are ones the person caused: a missing source or
    // an existing target.
    done.map_err(|e| bad(&e.to_string()))?;
    recorded?;
    db::record_edit(&state.db, session.id).await?;
    if let Some(path) = put {
        let by = std::slice::from_ref(&access.user.id);
        db::record_file_edits(&state.db, session.id, &path, by).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
