//! A session's files, one at a time.

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{get, post},
};
use git2::Repository;
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, exclusive, in_repo, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db,
    git::ops::{self, Author, Change, Document, Documents, Open},
    open_commit,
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
) -> Result<Vec<u8>, ApiError> {
    let path = clean_path(&path)?;
    let (_, repo, open) = session(&state, &access.workspace, session_id).await?;
    repo.run(move |r| ops::read_file(r, open, &path))
        .await?
        .ok_or(ApiError::NotFound)
}

/// A file as it was before the session changed it: what the session's changes
/// are counted against, also when the default branch has moved on.
async fn read_base_file(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<Vec<u8>, ApiError> {
    let path = clean_path(&path)?;
    let (_, repo, open) = session(&state, &access.workspace, session_id).await?;
    repo.run(move |r| ops::read_file(r, Open::read(r, open)?.base, &path))
        .await?
        .ok_or(ApiError::NotFound)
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
    autosave(&state, &access, session_id, change).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<StatusCode, ApiError> {
    let path = clean_path(&path)?;
    let change = Change::Delete { path };
    autosave(&state, &access, session_id, change).await?;
    Ok(StatusCode::NO_CONTENT)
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
    let change = Change::Rename {
        from: clean_path(&rename.from)?,
        to: clean_path(&rename.to)?,
    };
    autosave(&state, &access, session_id, change).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Copies a file beside itself, and answers with the copy's path.
async fn duplicate(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<FileQuery>,
) -> Result<Json<String>, ApiError> {
    let path = clean_path(&request.path)?;
    let copy = edit(&state, &access, session_id, move |r, open, author| {
        let (copy, with_copy) =
            ops::duplicate_file(r, open, &path, author)?.ok_or(ApiError::NotFound)?;
        Ok((copy, with_copy, Documents::new()))
    });
    Ok(Json(copy.await?))
}

/// Makes one file operation in the session's open commit.
/// Text is edited live instead; this is for new files, uploads, moves and deletes.
async fn autosave(
    state: &AppState,
    access: &Access<Write>,
    session_id: Uuid,
    change: Change,
) -> Result<(), ApiError> {
    edit(state, access, session_id, move |r, open, author| {
        let renamed = match &change {
            Change::Rename { from, to } => moved(r, open, from, to)?,
            Change::Put { .. } | Change::Delete { .. } => Documents::new(),
        };
        // The only ways this fails are ones the person caused: a missing
        // source or an existing target.
        let changed = ops::change_files(r, open, &[change], author);
        let changed = changed.map_err(|why| bad(&why.to_string()))?;
        Ok(((), changed, renamed))
    })
    .await
}

/// The files that move with `from`: itself, or everything in it if it is a folder.
fn moved(r: &Repository, open: Open, from: &str, to: &str) -> anyhow::Result<Documents> {
    let files = ops::files_at(r, open.id, from)?.into_iter();
    let moved = files.map(|(path, _)| {
        let now = format!("{to}{}", &path[from.len()..]);
        (path, Document::MovedTo(now))
    });
    Ok(moved.collect())
}

/// Replaces the session's open commit with what `change` makes of it. That is
/// something for the caller, the new commit, and the files it has under another
/// name.
///
/// Live edits go to git first, so a move carries them along; afterwards the
/// live documents follow what git has: moved with the file, or brought in
/// line with its new content.
async fn edit<T: Send + 'static>(
    state: &AppState,
    access: &Access<Write>,
    session_id: Uuid,
    change: impl FnOnce(&Repository, Open, &Author) -> Result<(T, Open, Documents), ApiError>
    + Send
    + 'static,
) -> Result<T, ApiError> {
    let (_, repo, _) = session(state, &access.workspace, session_id).await?;
    let (author, by) = (author(&access.user), Some(access.user.id.clone()));
    let made = exclusive(state, &repo, session_id, move |db, repo, open| async move {
        let (made, to, renamed) = in_repo(&repo, move |r| change(r, open, &author)).await?;
        let now = open_commit::replace(&db, &repo, session_id, open, to, renamed, by).await?;
        Ok((made, Some(now)))
    })
    .await?;
    db::record_edit(&state.db, session_id).await?;
    Ok(made)
}
