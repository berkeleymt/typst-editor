//! Putting a session's files back to an earlier version.

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post},
};
use git2::{Oid, Repository};
use serde::{Deserialize, Serialize};
use serde_json::json;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    ApiError, author, bad,
    browse::{commit_now, in_history},
    clean_path, ctx,
    files::FileQuery,
    session, session_again,
};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    collab::Reset,
    db,
    git::ops::{self, Resolved},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/w/{workspace}/sessions/{session}/restore-all",
            post(restore_all),
        )
        .route("/api/w/{workspace}/sessions/{session}/edits", get(edits))
        .route(
            "/api/w/{workspace}/sessions/{session}/restore",
            post(restore),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/discard",
            post(discard_file),
        )
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct FileEdits {
    /// The server's clock now. Sent back as `as_of` when restoring, to learn
    /// whether anyone else has edited the file since.
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    as_of: OffsetDateTime,
    /// Everyone who edited the file in this session, latest first.
    editors: Vec<db::FileEditor>,
}

/// Who has edited a file in the session, and when.
async fn edits(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<FileQuery>,
) -> Result<Json<FileEdits>, ApiError> {
    let path = clean_path(&query.path)?;
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    // Edits are recorded when they are saved; save what is pending first.
    state.collab.flush(&ctx(&session, &repo)).await?;
    let (as_of, editors) = db::file_editors(&state.db, session.id, &path).await?;
    Ok(Json(FileEdits { as_of, editors }))
}

/// Which version to put back: one from the default branch's history, or one
/// saved when an earlier restore replaced it.
#[derive(Deserialize)]
struct Restore {
    /// The file's name now, or the one it had in that version.
    path: String,
    /// The file to restore it into, if the person was already told which.
    into: Option<String>,
    commit: Option<String>,
    saved: Option<Uuid>,
    /// `as_of` from `edits`, read when the person opened the version. If
    /// someone else edited the file after it, the restore is refused...
    #[serde(default, with = "time::serde::rfc3339::option")]
    as_of: Option<OffsetDateTime>,
    /// ...unless they were warned and want it anyway.
    #[serde(default)]
    force: bool,
    /// Take back only what `commit` changed in the file, and keep what was
    /// edited since. `path` is its name in that commit.
    #[serde(default)]
    undo: bool,
    /// With `undo`: only this one of its changes.
    change: Option<ops::ChangedLines>,
}

enum Restored {
    Done {
        /// The file's name now, which it was restored under.
        path: String,
        /// The id the replaced content was saved under; `None` if there was no file.
        kept: Option<Uuid>,
        /// The other files that went, to make room for this one.
        removed: Vec<String>,
    },
    /// The file already is that version: nobody edited anything.
    Unchanged {
        path: String,
    },
    EditedBy {
        path: String,
        editors: Vec<db::FileEditor>,
    },
    /// What was to be undone has been edited since.
    Overlaps {
        path: String,
    },
    /// Bringing a file back would remove others, made since.
    InTheWay {
        path: String,
    },
    NoSuchVersion,
}

/// The name that `file`, as it was called in the version from `source` or is
/// called now, has in the session. `file` itself if there is no telling.
/// With `is_old` it is the one from the version, which another file may have
/// got since.
fn name_here(
    r: &Repository,
    branch: &str,
    refname: &str,
    renames: Vec<(String, String)>,
    source: Option<Oid>,
    file: String,
    is_old: bool,
) -> anyhow::Result<String> {
    let tip = ops::ref_head(r, refname)?;
    if !is_old && ops::file_entry(r, tip, &file)?.is_some() {
        return Ok(file);
    }
    let head = ops::branch_head(r, branch)?;
    let Some(name) = ops::name_since(r, head, source, &file)? else {
        return Ok(file);
    };
    let mut moved = renames.into_iter().filter(|(from, _)| *from == name);
    let name = match (moved.next(), moved.next()) {
        (None, _) => name,
        (Some((_, to)), None) => to,
        // Another file got the name and moved too: no telling which is it.
        _ => return Ok(file),
    };
    let is_here = ops::file_entry(r, tip, &name)?.is_some();
    Ok(if is_here { name } else { file })
}

/// The version of the session's `file` at `commit`, where it may have been
/// called `asked` or something else again.
fn entry_at(
    r: &Repository,
    branch: &str,
    commit: Oid,
    asked: &str,
    file: &str,
    renames: &[(String, String)],
) -> anyhow::Result<Option<ops::Entry>> {
    let head = ops::branch_head(r, branch)?;
    if !in_history(r, head, commit) {
        return Ok(None);
    }
    if let Some(entry) = ops::file_entry(r, commit, asked)? {
        return Ok(Some(entry));
    }
    let renamed = renames.iter().find(|(_, to)| to == file);
    let name = renamed.map_or(file, |(from, _)| from);
    match ops::name_at(r, head, commit, name)? {
        Some(name) => ops::file_entry(r, commit, &name),
        None => Ok(None),
    }
}

/// Replaces a file with an older version of it. What it replaces is saved
/// first, and everyone in the session is told.
async fn restore(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<Restore>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let path = clean_path(&request.path)?;
    let into = request.into.as_deref().map(clean_path).transpose()?;
    let source = match (&request.commit, request.saved) {
        (Some(commit), None) => Ok(Oid::from_str(commit).map_err(|_| ApiError::NotFound)?),
        (None, Some(saved)) => Err(saved),
        _ => return Err(bad("send either `commit` or `saved`")),
    };
    let (undo, change) = (request.undo, request.change);
    if undo && source.is_err() {
        return Err(bad("only a commit can be undone"));
    }
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let author = author(&access.user);
    let (db, branch, refname) = (
        state.db.clone(),
        workspace.default_branch.clone(),
        session.branch.clone(),
    );
    let (user_id, file) = (access.user.id.clone(), path);
    let workspace_id = workspace.id;

    let restored = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Restored> = async {
                let renames = db::session_renames(&db, session_id).await?;
                let asked = file.clone();
                let file = if let Some(into) = into {
                    into
                } else {
                    let (branch, refname) = (branch.clone(), refname.clone());
                    let renames = renames.clone();
                    repo.run(move |r| {
                        name_here(r, &branch, &refname, renames, source.ok(), file, undo)
                    })
                    .await?
                };
                let version = match source {
                    Ok(commit) if undo => {
                        let (refname, file) = (refname.clone(), file.clone());
                        let name = file.clone();
                        let undone = repo.run(move |r| {
                            if !in_history(r, ops::branch_head(r, &branch)?, commit) {
                                return Ok(None);
                            }
                            let tip = ops::ref_head(r, &refname)?;
                            ops::undo(r, commit, &asked, change, tip, &name)
                        });
                        match undone.await? {
                            Some(ops::Undone::To(version)) => Some(version),
                            Some(ops::Undone::Overlaps) => {
                                return Ok(Restored::Overlaps { path: file });
                            }
                            None => None,
                        }
                    }
                    Ok(commit) => {
                        let file = file.clone();
                        repo.run(move |r| entry_at(r, &branch, commit, &asked, &file, &renames))
                            .await?
                            .map(Some)
                    }
                    Err(saved) => {
                        match db::saved_version_content(&db, workspace_id, saved).await? {
                            Some(content) => {
                                let (refname, file) = (refname.clone(), file.clone());
                                repo.run(move |r| {
                                    let tip = ops::ref_head(r, &refname)?;
                                    ops::content_entry(r, tip, &file, &content)
                                        .map(|v| Some(Some(v)))
                                })
                                .await?
                            }
                            None => None,
                        }
                    }
                };
                let (current, replaced) = {
                    let (refname, file) = (refname.clone(), file.clone());
                    repo.run(move |r| {
                        let tip = ops::ref_head(r, &refname)?;
                        Ok((
                            ops::file_entry(r, tip, &file)?,
                            ops::in_the_way(r, tip, &file)?,
                        ))
                    })
                    .await?
                };
                if let (Some(as_of), false) = (request.as_of, request.force || undo) {
                    // Also of what goes to make room for the file.
                    let mut others: Vec<db::FileEditor> = Vec::new();
                    for path in replaced.iter().map(|(path, _)| path).chain([&file]) {
                        for editor in
                            db::file_editors_since(&db, session_id, path, as_of, &user_id).await?
                        {
                            if !others.iter().any(|other| other.id == editor.id) {
                                others.push(editor);
                            }
                        }
                    }
                    if !others.is_empty() {
                        return Ok(Restored::EditedBy {
                            path: file,
                            editors: others,
                        });
                    }
                }
                let Some(version) = version else {
                    return Ok(Restored::NoSuchVersion);
                };
                if current == version {
                    return Ok(Restored::Unchanged { path: file });
                }
                if undo && replaced.iter().any(|(path, _)| *path != file) {
                    return Ok(Restored::InTheWay { path: file });
                }
                let (mut kept, mut removed) = (None, Vec::new());
                for (path, content) in &replaced {
                    let saved = db::save_version(&db, session_id, path, content, &user_id).await?;
                    if *path == file {
                        kept = Some(saved);
                    } else {
                        db::record_file_edit(&db, session_id, path, &user_id).await?;
                        removed.push(path.clone());
                    }
                }
                let files = [(file.clone(), version)];
                repo.run(move |r| ops::put_back(r, &refname, &files, &author))
                    .await?;
                Ok(Restored::Done {
                    path: file,
                    kept,
                    removed,
                })
            }
            .await;
            let reset = match &done {
                Ok(Restored::Done { path, removed, .. }) => {
                    let changed = removed.iter().chain([path]).cloned();
                    Some(Reset::Paths(changed.collect()))
                }
                _ => None,
            };
            (done, reset)
        })
        .await??;

    match restored {
        Restored::Done { path, kept, .. } => {
            db::record_edit(&state.db, session.id).await?;
            db::record_file_edit(&state.db, session.id, &path, &access.user.id).await?;
            let notice = json!({
                "type": if undo { "undone" } else { "restored" },
                "path": path,
                "by": { "id": access.user.id, "name": access.user.name },
                "saved": kept,
            });
            state.collab.notify(session.id, notice.to_string()).await;
            Ok(Json(
                json!({ "path": path, "saved": kept, "changed": true }),
            ))
        }
        Restored::Unchanged { path } => Ok(Json(
            json!({ "path": path, "saved": null, "changed": false }),
        )),
        Restored::Overlaps { path } => Err(ApiError::Conflict(json!({
            "error": "these lines have been edited since that commit",
            "path": path,
            "overlaps": true,
        }))),
        Restored::InTheWay { path } => Err(ApiError::Conflict(json!({
            "error": format!("Newer files are where {path} was. Nothing was changed."),
            "path": path,
        }))),
        Restored::EditedBy { path, editors } => Err(ApiError::Conflict(json!({
            "error": "someone else has edited this file since you opened that version",
            "path": path,
            "edited_by": editors,
        }))),
        Restored::NoSuchVersion => Err(ApiError::NotFound),
    }
}

/// Drops the session's uncommitted changes to one file, putting it back to
/// the default branch's version: an added file goes away, a deleted one comes
/// back. What is dropped is saved first, like a restore, and everyone in the
/// session is told.
async fn discard_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<FileQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let path = clean_path(&request.path)?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let (db, workspace_id, branch) = (
        state.db.clone(),
        workspace.id,
        workspace.default_branch.clone(),
    );
    let (user_id, file) = (access.user.id.clone(), path.clone());

    // `None` if the session hasn't changed the file. Else the id its content
    // was saved under, and the name it went back to if a rename was undone.
    let discarded = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Option<(Option<Uuid>, Option<String>)>> = async {
                let (session, base) = session_again(&db, workspace_id, session_id).await?;
                let renames = db::session_renames(&db, session_id).await?;
                let (refname, path) = (session.branch.clone(), file.clone());
                let recorded = renames.clone();
                // The paths to put back (both sides of a rename) and the content to keep.
                let found = repo
                    .run(move |r| {
                        let tip = ops::ref_head(r, &refname)?;
                        let changed = ops::changed_files(r, base, tip)?;
                        if !changed.iter().any(|f| f.path == path) {
                            return Ok(None);
                        }
                        let paths = ops::with_both_sides(vec![path], &changed, &recorded);
                        let mut content = None;
                        for path in &paths {
                            content = content.or(ops::read_file(r, tip, path)?);
                        }
                        Ok(Some((paths, content)))
                    })
                    .await?;
                let Some((paths, content)) = found else {
                    return Ok(None);
                };
                // A renamed file goes back to its old name; keep its content under that.
                let renamed_from = renames
                    .iter()
                    .find(|(from, to)| paths.contains(from) && paths.contains(to))
                    .map(|(from, _)| from.clone());
                let keep_as = renamed_from.as_ref().unwrap_or(&file);
                let kept = match content {
                    Some(content) => {
                        Some(db::save_version(&db, session_id, keep_as, &content, &user_id).await?)
                    }
                    // The session had deleted the file: there is nothing to keep.
                    None => None,
                };
                // The same as settling a conflict in the default branch's favour.
                let mut base = base;
                for path in paths.clone() {
                    let (branch, refname) = (branch.clone(), session.branch.clone());
                    let resolved = repo
                        .run(move |r| {
                            ops::resolve(
                                r,
                                &branch,
                                base,
                                &refname,
                                &path,
                                &path,
                                ops::Keep::Theirs,
                                ops::Seen::default(),
                            )
                        })
                        .await?;
                    if let Resolved::Done(new_base) = resolved {
                        base = new_base;
                        db::set_session_base(&db, session_id, &base.to_string()).await?;
                    }
                }
                db::forget_file_changes(&db, session_id, Some(&paths)).await?;
                Ok(Some((kept, renamed_from)))
            }
            .await;
            let reset = matches!(done, Ok(Some(_))).then_some(Reset::Reconcile);
            (done, reset)
        })
        .await??;

    let Some((kept, renamed_from)) = discarded else {
        return Ok(Json(
            json!({ "discarded": false, "saved": null, "from": null }),
        ));
    };
    let notice = json!({
        "type": "discarded",
        "path": path,
        "from": renamed_from,
        "by": { "id": access.user.id, "name": access.user.name },
        "saved": kept,
    });
    state.collab.notify(session.id, notice.to_string()).await;
    Ok(Json(
        json!({ "discarded": true, "saved": kept, "from": renamed_from }),
    ))
}

#[derive(Deserialize)]
struct RestoreAll {
    commit: String,
    /// When the person opened that version, as in `Restore`.
    #[serde(default, with = "time::serde::rfc3339::option")]
    as_of: Option<OffsetDateTime>,
    #[serde(default)]
    force: bool,
}

/// A file a whole-workspace restore would replace that others have edited since.
#[derive(Serialize)]
struct EditedFile {
    path: String,
    edited_by: Vec<db::FileEditor>,
}

enum RestoredAll {
    /// Each file that changed, with the id its content was saved under
    /// (`None` for a file that wasn't there).
    Done(Vec<(String, Option<Uuid>)>),
    Edited(Vec<EditedFile>),
}

/// Puts every file in the session back to how the workspace was at a commit,
/// as uncommitted edits: changed files go back, deleted ones return, ones
/// added since are removed. What it replaces is saved first, and everyone in
/// the session is told.
async fn restore_all(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<RestoreAll>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let (_, commit) = commit_now(&state, workspace, &request.commit).await?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let author = author(&access.user);
    let (db, refname, user_id) = (
        state.db.clone(),
        session.branch.clone(),
        access.user.id.clone(),
    );

    let restored = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<RestoredAll> = async {
                // Each file that differs: what the session has, and what the commit had.
                type Differing = (String, Option<Vec<u8>>, Option<ops::Entry>);
                let differing: Vec<Differing> = {
                    let refname = refname.clone();
                    repo.run(move |r| {
                        let tip = ops::ref_head(r, &refname)?;
                        ops::changed_files(r, tip, commit)?
                            .into_iter()
                            .map(|file| {
                                let now = ops::read_file(r, tip, &file.path)?;
                                let then = ops::file_entry(r, commit, &file.path)?;
                                Ok((file.path, now, then))
                            })
                            .collect()
                    })
                    .await?
                };
                if let (Some(as_of), false) = (request.as_of, request.force) {
                    let mut edited = Vec::new();
                    for (path, ..) in &differing {
                        let edited_by =
                            db::file_editors_since(&db, session_id, path, as_of, &user_id).await?;
                        if !edited_by.is_empty() {
                            edited.push(EditedFile {
                                path: path.clone(),
                                edited_by,
                            });
                        }
                    }
                    if !edited.is_empty() {
                        return Ok(RestoredAll::Edited(edited));
                    }
                }

                let mut files = Vec::new();
                let mut versions = Vec::new();
                for (path, now, then) in differing {
                    if then.is_none() {
                        db::forget_renames_to(&db, session_id, &path).await?;
                    }
                    let kept = match now {
                        Some(now) => {
                            Some(db::save_version(&db, session_id, &path, &now, &user_id).await?)
                        }
                        None => None,
                    };
                    versions.push((path.clone(), then));
                    files.push((path, kept));
                }
                if !versions.is_empty() {
                    repo.run(move |r| ops::put_back(r, &refname, &versions, &author))
                        .await?;
                }
                Ok(RestoredAll::Done(files))
            }
            .await;
            let changed = matches!(&done, Ok(RestoredAll::Done(files)) if !files.is_empty());
            (done, changed.then_some(Reset::Reconcile))
        })
        .await??;

    match restored {
        RestoredAll::Done(files) => {
            for (path, _) in &files {
                db::record_file_edit(&state.db, session.id, path, &access.user.id).await?;
            }
            let files: Vec<serde_json::Value> = files
                .into_iter()
                .map(|(path, saved)| json!({ "path": path, "saved": saved }))
                .collect();
            if !files.is_empty() {
                db::record_edit(&state.db, session.id).await?;
                let notice = json!({
                    "type": "restored_all",
                    "commit": request.commit,
                    "by": { "id": access.user.id, "name": access.user.name },
                    "files": files,
                });
                state.collab.notify(session.id, notice.to_string()).await;
            }
            Ok(Json(json!({ "files": files })))
        }
        RestoredAll::Edited(edited) => Err(ApiError::Conflict(json!({
            "error": "others have edited these files since you opened that version",
            "edited": edited,
        }))),
    }
}
