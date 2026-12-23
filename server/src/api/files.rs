//! A session's files, one at a time.

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{get, post},
};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, ctx, open_now, session};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db,
    git::{
        RepoHandle,
        ops::{self, Change, Document, Documents, Open},
    },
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
        path: path.clone(),
        content: content.to_vec(),
    };
    autosave(&state, &access, session_id, change, Vec::new()).await?;
    db::record_file_edit(&state.db, session_id, &path, &access.user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id, path)): Path<(String, Uuid, String)>,
) -> Result<StatusCode, ApiError> {
    let path = clean_path(&path)?;
    let change = Change::Delete { path };
    autosave(&state, &access, session_id, change, Vec::new()).await?;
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
    let (from, to) = (clean_path(&rename.from)?, clean_path(&rename.to)?);
    // The files that move: `from` itself, or everything in it if it is a folder.
    let (session, repo, open) = session(&state, &access.workspace, session_id).await?;
    let moved: Vec<(String, String)> = {
        let (from, to) = (from.clone(), to.clone());
        repo.run(move |r| {
            let folder = format!("{from}/");
            Ok(ops::list_files(r, open)?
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
    autosave(&state, &access, session_id, change, moved.clone()).await?;
    // Moving a file is a change to it, whoever typed in it before.
    for (_, now) in &moved {
        db::record_file_edit(&state.db, session.id, now, &access.user.id).await?;
    }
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
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let (ctx, db) = (ctx(&session, &repo), state.db.clone());
    let author = author(&access.user);
    let copy = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Option<(String, Documents)>> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let copied = repo
                    .run(move |r| ops::duplicate_file(r, open, &path, &author))
                    .await?;
                let Some((copy, with_copy)) = copied else {
                    return Ok(None);
                };
                let renamed = Documents::new();
                let now =
                    open_commit::replace(&db, &repo, session_id, open, with_copy, renamed).await?;
                Ok(Some((copy, now.documents)))
            }
            .await;
            match done {
                Ok(Some((copy, renamed))) => (Ok(Some(copy)), Some(renamed)),
                Ok(None) => (Ok(None), None),
                Err(e) => (Err(e), None),
            }
        })
        .await??
        .ok_or(ApiError::NotFound)?;
    db::record_edit(&state.db, session.id).await?;
    db::record_file_edit(&state.db, session.id, &copy, &access.user.id).await?;
    Ok(Json(copy))
}

/// Records that `user_id` deleted `path`, which ends any rename to it.
async fn record_deletion(
    db: &sqlx::PgPool,
    repo: &RepoHandle,
    session_id: Uuid,
    path: &str,
    user_id: &str,
) -> anyhow::Result<()> {
    db::record_file_edit(db, session_id, path, user_id).await?;
    // A file deleted after being renamed in the session shows up as its old
    // name deleted, so that is where its editors are credited. Not if the old
    // name is a file again: that one is someone else's.
    let renames = db::session_renames(db, session_id).await?;
    if let Some((from, _)) = renames.into_iter().find(|(_, to)| to == path) {
        let old_name = from.clone();
        let open = db::open_commit(db, session_id).await?;
        let old_name_free = repo
            .run(move |r| Ok(ops::read_file(r, open, &old_name)?.is_none()))
            .await?;
        if old_name_free {
            db::merge_file_edits(db, session_id, path, &from).await?;
        }
    }
    db::forget_renames_to(db, session_id, path).await
}

/// Makes one file operation in the session's open commit.
/// Text is edited live instead; this is for new files, uploads, moves and deletes.
/// `moved` is the `(from, to)` of each file that a rename moves.
async fn autosave(
    state: &AppState,
    access: &Access<Write>,
    session_id: Uuid,
    change: Change,
    moved: Vec<(String, String)>,
) -> Result<(), ApiError> {
    let (session, repo, _) = session(state, &access.workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let deleted = match &change {
        Change::Delete { path } => Some(path.clone()),
        _ => None,
    };
    let author = author(&access.user);
    let (db, user_id) = (state.db.clone(), access.user.id.clone());
    // Live edits go to git first, so a move carries them along; afterwards the
    // live documents follow what git has: moved with the file, or brought in
    // line with its new content.
    // Why it can't be done, if it can't.
    let refused: Option<anyhow::Error> = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Result<Documents, anyhow::Error>> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let changed = repo
                    .run(move |r| ops::change_files(r, open, &[change], &author))
                    .await;
                // The only ways this fails are ones the person caused: a
                // missing source or an existing target.
                let changed = match changed {
                    Ok(changed) => changed,
                    Err(e) => return Ok(Err(e)),
                };
                let renamed = moved
                    .iter()
                    .map(|(from, to)| (from.clone(), Document::MovedTo(to.clone())))
                    .collect();
                let now =
                    open_commit::replace(&db, &repo, session_id, open, changed, renamed).await?;
                Ok(Ok(now.documents))
            }
            .await;
            // Along with the change itself, so that a file moved to a name that
            // just became free isn't taken for the one deleted there.
            let recorded = match (&done, deleted) {
                (Ok(Ok(_)), Some(path)) => {
                    record_deletion(&db, &repo, session_id, &path, &user_id).await
                }
                (Ok(Ok(_)), None) => db::record_renames(&db, session_id, &moved).await,
                _ => Ok(()),
            };
            match done {
                Ok(Ok(renamed)) => (recorded.map(|()| None), Some(renamed)),
                Ok(Err(refused)) => (Ok(Some(refused)), None),
                Err(e) => (Err(e), None),
            }
        })
        .await??;
    if let Some(why) = refused {
        return Err(bad(&why.to_string()));
    }
    db::record_edit(&state.db, session.id).await?;
    Ok(())
}
