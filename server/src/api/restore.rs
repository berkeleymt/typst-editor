//! Putting a session's files back to an earlier version.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use git2::{Oid, Repository};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    ApiError, author, bad,
    browse::{commit_now, in_history, session_ids},
    clean_path, ctx,
    files::FileQuery,
    open_now, session,
};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db,
    git::{
        RepoHandle,
        ops::{self, Documents, Open},
    },
    open_commit,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/w/{workspace}/sessions/{session}/restore-all",
            post(restore_all),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/open-commit",
            get(open_commit),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/restore",
            post(restore),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/discard",
            post(discard_file),
        )
}

/// The session's open commit, with all that was typed until now. Someone who
/// looks at an old version keeps it, to send as `seen` if they restore that.
async fn open_commit(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    state.collab.flush(&ctx(&session, &repo)).await?;
    let open = db::open_commit(&state.db, session.id).await?;
    Ok(Json(json!({ "id": open.to_string() })))
}

/// A file that a restore would replace and that isn't what the person saw.
#[derive(Serialize)]
struct Changed {
    path: String,
    /// The names of those whose edits it can be: who made its uncommitted
    /// changes, and the commits to it since.
    edited_by: Vec<String>,
}

/// Which of these files are something else in the open commit than in `seen`,
/// a commit. All of them, if there is no such commit (any more).
async fn changed_since(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    open: Open,
    seen: Oid,
    paths: Vec<String>,
) -> anyhow::Result<Vec<Changed>> {
    let changed =
        repo.read_history(move |r, changes| ops::changed_since(r, changes, seen, open, paths));
    let mut all = Vec::new();
    for (path, mut edited_by) in changed.await? {
        for (_, name, _) in db::editors_of(db, session, Some(std::slice::from_ref(&path))).await? {
            if !edited_by.contains(&name) {
                edited_by.push(name);
            }
        }
        all.push(Changed { path, edited_by });
    }
    Ok(all)
}

/// The commit a request names as `seen`.
fn seen_commit(seen: Option<&str>) -> Result<Option<Oid>, ApiError> {
    let seen = seen.map(Oid::from_str).transpose();
    seen.map_err(|_| bad("`seen` isn't a commit"))
}

/// A file, by the name it had in a commit of the default branch.
#[derive(Deserialize)]
struct FileAt {
    commit: String,
    path: String,
}

/// Which version to put back: one from the default branch's history, or one
/// kept when something replaced it. Fields that it doesn't have are refused: a
/// tab from before `seen` says in others what it must not replace.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Restore {
    /// The file's name now, or the one it had in that version.
    path: String,
    /// The file to restore it into, if the person was already told which.
    into: Option<String>,
    /// The file it is a version of, if that is known by another commit than the
    /// one it comes from. By then another file can have the name in that one.
    of: Option<FileAt>,
    commit: String,
    /// The commit with the files as the person last saw them. If what would be
    /// replaced is something else by now, nothing is. Without it, whatever is
    /// there is replaced.
    seen: Option<String>,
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
        /// The commit that has the replaced content; `None` if there was no file.
        kept: Option<Oid>,
        /// The session's open commit now.
        open: Oid,
        /// Files that are called something else now.
        renamed: Documents,
    },
    /// The file already is that version: nobody edited anything.
    Unchanged {
        path: String,
    },
    Changed {
        path: String,
        changed: Vec<Changed>,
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
    tip: Oid,
    moves: Vec<(String, String)>,
    source: Oid,
    file: String,
    is_old: bool,
) -> anyhow::Result<String> {
    if !is_old && ops::file_entry(r, tip, &file)?.is_some() {
        return Ok(file);
    }
    let head = ops::branch_head(r, branch)?;
    let Some(name) = ops::name_since(r, head, Some(source), &file)? else {
        return Ok(file);
    };
    let renamed = moves.into_iter().find(|(from, _)| *from == name);
    let name = renamed.map_or(name, |(_, to)| to);
    let is_here = ops::file_entry(r, tip, &name)?.is_some();
    Ok(if is_here { name } else { file })
}

/// The version of the session's `file` at `commit`, where it may have been
/// called `asked` or something else again. `tip` is the open commit.
#[allow(clippy::too_many_arguments)]
fn entry_at(
    r: &Repository,
    branch: &str,
    sessions: &[Uuid],
    tip: Oid,
    commit: Oid,
    asked: &str,
    file: &str,
    moves: &[(String, String)],
) -> anyhow::Result<Option<ops::Entry>> {
    let renamed = moves.iter().find(|(_, to)| to == file);
    let name = renamed.map_or(file, |(from, _)| from);
    let head = ops::branch_head(r, branch)?;
    if !in_history(r, head, commit) {
        let Some(replaced) = ops::replaced(r, sessions, commit)? else {
            return Ok(None);
        };
        let path = if replaced.has(asked) { asked } else { name };
        return replaced.entry(r, path, tip, file);
    }
    if let Some(entry) = ops::file_entry(r, commit, asked)? {
        return Ok(Some(entry));
    }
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
    let commit = Oid::from_str(&request.commit).map_err(|_| ApiError::NotFound)?;
    let of = match request.of {
        Some(of) => {
            let at = Oid::from_str(&of.commit).map_err(|_| ApiError::NotFound)?;
            Some((at, clean_path(&of.path)?))
        }
        None => None,
    };
    let (undo, change) = (request.undo, request.change);
    let seen = seen_commit(request.seen.as_deref())?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let (author, replacer) = (author(&access.user), access.user.id.clone());
    let (db, branch) = (state.db.clone(), workspace.default_branch.clone());
    let (user_id, file) = (access.user.id.clone(), path);
    let sessions = session_ids(&state, workspace).await?;

    let restored = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Restored> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let tip = open.id;
                let moves = repo.run(move |r| ops::moves(r, open.base, open.id)).await?;
                let asked = file.clone();
                let file = if let Some(into) = into {
                    into
                } else {
                    let (branch, moves) = (branch.clone(), moves.clone());
                    let (at, name, is_old) = match of {
                        Some((at, name)) => (at, name, true),
                        None => (commit, file, undo),
                    };
                    repo.run(move |r| name_here(r, &branch, tip, moves, at, name, is_old))
                        .await?
                };
                let version = if undo {
                    let name = file.clone();
                    let undone = repo.run(move |r| {
                        if !in_history(r, ops::branch_head(r, &branch)?, commit) {
                            return Ok(None);
                        }
                        ops::undo(r, commit, &asked, change, tip, &name)
                    });
                    match undone.await? {
                        Some(ops::Undone::To(version)) => Some(version),
                        Some(ops::Undone::Overlaps) => {
                            return Ok(Restored::Overlaps { path: file });
                        }
                        None => None,
                    }
                } else {
                    let file = file.clone();
                    repo.run(move |r| {
                        entry_at(r, &branch, &sessions, tip, commit, &asked, &file, &moves)
                    })
                    .await?
                    .map(Some)
                };
                let (current, replaced) = {
                    let file = file.clone();
                    repo.run(move |r| {
                        Ok((
                            ops::file_entry(r, tip, &file)?,
                            ops::in_the_way(r, tip, &file)?,
                        ))
                    })
                    .await?
                };
                let Some(version) = version else {
                    return Ok(Restored::NoSuchVersion);
                };
                if current == version {
                    return Ok(Restored::Unchanged { path: file });
                }
                if let Some(seen) = seen {
                    // Also what goes to make room for the file.
                    let others = replaced.iter().filter(|(path, _)| *path != file);
                    let paths = others.map(|(path, _)| path.clone()).chain([file.clone()]);
                    let changed =
                        changed_since(&db, &repo, session_id, open, seen, paths.collect()).await?;
                    if !changed.is_empty() {
                        return Ok(Restored::Changed {
                            path: file,
                            changed,
                        });
                    }
                }
                if undo && replaced.iter().any(|(path, _)| *path != file) {
                    return Ok(Restored::InTheWay { path: file });
                }
                for (path, _) in replaced.iter().filter(|(path, _)| *path != file) {
                    db::record_file_edit(&db, session_id, path, &user_id).await?;
                }
                let files = [(file.clone(), version)];
                let (kept, put_back) = repo
                    .run(move |r| {
                        let by = ops::By {
                            author: &author,
                            user: &replacer,
                        };
                        let kept = ops::keep_replaced(r, session_id, open, replaced, by)?;
                        Ok((kept, ops::put_back(r, open, &files, &author)?))
                    })
                    .await?;
                let kept = kept.filter(|_| current.is_some());
                let renamed = Documents::new();
                let now =
                    open_commit::replace(&db, &repo, session_id, open, put_back, renamed).await?;
                Ok(Restored::Done {
                    path: file,
                    kept,
                    open: now.open.id,
                    renamed: now.documents,
                })
            }
            .await;
            let reset = match &done {
                Ok(Restored::Done { renamed, .. }) => Some(renamed.clone()),
                _ => None,
            };
            (done, reset)
        })
        .await??;

    match restored {
        Restored::Done {
            path, kept, open, ..
        } => {
            db::record_edit(&state.db, session.id).await?;
            db::record_file_edit(&state.db, session.id, &path, &access.user.id).await?;
            let kept = kept.map(|commit| commit.to_string());
            let notice = json!({
                "type": if undo { "undone" } else { "restored" },
                "path": path,
                "by": { "id": access.user.id, "name": access.user.name },
                "saved": kept,
            });
            state.collab.notify(session.id, notice.to_string()).await;
            Ok(Json(
                json!({ "path": path, "saved": kept, "changed": true, "open_commit": open.to_string() }),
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
        Restored::Changed { path, changed } => Err(ApiError::Conflict(json!({
            "error": "this file has changed since you opened that version",
            "path": path,
            "changed": changed,
        }))),
        Restored::NoSuchVersion => Err(ApiError::NotFound),
    }
}

/// The commit that has a discarded file's content, and the name the file
/// went back to if a rename was undone.
type Discarded = (Option<Oid>, Option<String>);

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
    let db = state.db.clone();
    let file = path.clone();

    let (author, replacer) = (author(&access.user), access.user.id.clone());
    // `None` if the session hasn't changed the file.
    let discarded = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<Option<(Discarded, Documents)>> = async {
                let open = open_now(&db, &repo, session_id).await?;
                let path = file.clone();
                // The paths to put back (both sides of a rename) and the content to keep.
                let found = repo
                    .run(move |r| {
                        let ops::Open { base, id: tip, .. } = open;
                        let changed = ops::changed_files(r, base, tip)?;
                        if !changed.iter().any(|f| f.path == path) {
                            return Ok(None);
                        }
                        let renames = ops::renames(r, base, tip)?;
                        let paths = ops::with_both_sides(vec![path], &renames);
                        let mut content = None;
                        for path in &paths {
                            content = content.or(ops::file_entry(r, tip, path)?);
                        }
                        // A renamed file goes back to its old name.
                        let mut renames = renames.into_iter();
                        let renamed = renames.find(|(_, to)| paths.contains(to));
                        Ok(Some((paths, content, renamed.map(|(from, _)| from))))
                    })
                    .await?;
                let Some((paths, content, renamed_from)) = found else {
                    return Ok(None);
                };
                // Its content is kept under that name.
                let keep_as = renamed_from.as_ref().unwrap_or(&file).clone();
                let put_back = paths.clone();
                let (without, kept) = repo
                    .run(move |r| {
                        let by = ops::By {
                            author: &author,
                            user: &replacer,
                        };
                        // If the session had deleted the file, there is nothing to keep.
                        let dropped = content.map(|entry| (keep_as, entry)).into_iter().collect();
                        let kept = ops::keep_replaced(r, session_id, open, dropped, by)?;
                        let without = ops::discard(r, open, &put_back, &author)?;
                        // Files that had to go for one that came back.
                        let mut displaced = Vec::new();
                        for change in ops::changed_files(r, open.id, without.id)? {
                            if change.kind == ops::ChangeKind::Deleted
                                && !put_back.contains(&change.path)
                                && let Some(entry) = ops::file_entry(r, open.id, &change.path)?
                            {
                                displaced.push((change.path, entry));
                            }
                        }
                        ops::keep_replaced(r, session_id, open, displaced, by)?;
                        Ok((without, kept))
                    })
                    .await?;
                let renamed = Documents::new();
                let now =
                    open_commit::replace(&db, &repo, session_id, open, without, renamed).await?;
                db::forget_file_changes(&db, session_id, Some(&paths)).await?;
                Ok(Some(((kept, renamed_from), now.documents)))
            }
            .await;
            match done {
                Ok(Some((discarded, renamed))) => (Ok(Some(discarded)), Some(renamed)),
                Ok(None) => (Ok(None), None),
                Err(e) => (Err(e), None),
            }
        })
        .await??;

    let Some((kept, renamed_from)) = discarded else {
        return Ok(Json(
            json!({ "discarded": false, "saved": null, "from": null }),
        ));
    };
    let kept = kept.map(|commit| commit.to_string());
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
#[serde(deny_unknown_fields)]
struct RestoreAll {
    commit: String,
    /// As in `Restore`.
    seen: Option<String>,
}

enum RestoredAll {
    /// Each file that changed, with the commit that has its content (`None`
    /// for a file that wasn't there).
    Done(Vec<(String, Option<Oid>)>, Documents),
    Changed(Vec<Changed>),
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
    let seen = seen_commit(request.seen.as_deref())?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    let (author, replacer) = (author(&access.user), access.user.id.clone());
    let db = state.db.clone();

    let restored = state
        .collab
        .exclusive(&ctx, move || async move {
            let done: anyhow::Result<RestoredAll> = async {
                let open = open_now(&db, &repo, session_id).await?;
                // Each file that differs: what the session has, and what the commit had.
                type Differing = (String, Option<ops::Entry>, Option<ops::Entry>);
                let differing: Vec<Differing> = {
                    let tip = open.id;
                    repo.run(move |r| {
                        ops::changed_files(r, tip, commit)?
                            .into_iter()
                            .map(|file| {
                                let now = ops::file_entry(r, tip, &file.path)?;
                                let then = ops::file_entry(r, commit, &file.path)?;
                                Ok((file.path, now, then))
                            })
                            .collect()
                    })
                    .await?
                };
                if let Some(seen) = seen {
                    let paths = differing.iter().map(|(path, ..)| path.clone()).collect();
                    let changed = changed_since(&db, &repo, session_id, open, seen, paths).await?;
                    if !changed.is_empty() {
                        return Ok(RestoredAll::Changed(changed));
                    }
                }

                let mut files = Vec::new();
                let mut renamed = Documents::new();
                if !differing.is_empty() {
                    let (changed, put_back) = repo
                        .run(move |r| {
                            let had = differing
                                .iter()
                                .filter_map(|(path, now, _)| now.map(|now| (path.clone(), now)));
                            let had = had.collect();
                            let by = ops::By {
                                author: &author,
                                user: &replacer,
                            };
                            let kept = ops::keep_replaced(r, session_id, open, had, by)?;
                            let (mut files, mut versions) = (Vec::new(), Vec::new());
                            for (path, now, then) in differing {
                                files.push((path.clone(), kept.filter(|_| now.is_some())));
                                versions.push((path, then));
                            }
                            Ok((files, ops::put_back(r, open, &versions, &author)?))
                        })
                        .await?;
                    files = changed;
                    renamed = open_commit::replace(&db, &repo, session_id, open, put_back, renamed)
                        .await?
                        .documents;
                }
                Ok(RestoredAll::Done(files, renamed))
            }
            .await;
            let changed = match &done {
                Ok(RestoredAll::Done(files, renamed)) if !files.is_empty() => Some(renamed.clone()),
                _ => None,
            };
            (done, changed)
        })
        .await??;

    match restored {
        RestoredAll::Done(files, _) => {
            for (path, _) in &files {
                db::record_file_edit(&state.db, session.id, path, &access.user.id).await?;
            }
            let files: Vec<serde_json::Value> = files
                .into_iter()
                .map(|(path, kept)| {
                    json!({ "path": path, "saved": kept.map(|commit| commit.to_string()) })
                })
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
        RestoredAll::Changed(changed) => Err(ApiError::Conflict(json!({
            "error": "these files have changed since you opened that version",
            "changed": changed,
        }))),
    }
}
