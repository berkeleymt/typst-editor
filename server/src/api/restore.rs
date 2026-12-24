//! Putting a session's files back to an earlier version.

use std::convert::Infallible;

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use git2::{Oid, Repository};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{
    ApiError,
    amend::{Amend, Amended, amend},
    author, bad,
    browse::{commit_now, in_history, session_ids},
    clean_path, ctx, session,
};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    db,
    git::ops::{self, Document, Open},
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
    /// edited since; where those are the same lines, the file gets a conflict.
    /// `path` is its name in that commit.
    #[serde(default)]
    undo: bool,
    /// With `undo`: only this one of its changes.
    change: Option<ops::ChangedLines>,
}

/// Why nothing was restored.
enum Refused {
    NoSuchVersion,
    /// This file has a conflict to settle before it gets another.
    Unsettled(String),
    /// Bringing this file back would remove others, made since.
    InTheWay(String),
}

/// The name that `file`, as it was called in the version from `source` or is
/// called now, has in the session. `file` itself if there is no telling.
/// With `is_old` it is the one from the version, which another file may have
/// got since.
fn name_here(
    r: &Repository,
    branch: &str,
    tip: Oid,
    moves: &[(String, String)],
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
    let renamed = moves.iter().find(|(from, _)| *from == name);
    let name = renamed.map_or(name, |(_, to)| to.clone());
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
    let (author, branch) = (author(&access.user), workspace.default_branch.clone());
    let sessions = session_ids(&state, workspace).await?;

    let decide = move |r: &Repository, open: Open| {
        let tip = open.id;
        let moves = ops::moves(r, open.base, tip)?;
        let file = match into {
            Some(into) => into,
            None => {
                let (at, name, is_old) = match of {
                    // A saved copy has the name the file had in the session.
                    Some((at, name)) => {
                        let is_old = in_history(r, ops::branch_head(r, &branch)?, at);
                        (at, name, is_old)
                    }
                    None => (commit, path.clone(), undo),
                };
                name_here(r, &branch, tip, &moves, at, name, is_old)?
            }
        };
        let mut clash = None;
        let version = if !undo {
            entry_at(r, &branch, &sessions, tip, commit, &path, &file, &moves)?.map(Some)
        } else if in_history(r, ops::branch_head(r, &branch)?, commit) {
            match ops::undo(r, commit, &path, change, tip, &file)? {
                Some(ops::Undone::To(version)) => Some(version),
                Some(ops::Undone::Clashes(_)) if open.held(r)?.iter().any(|u| u.path == file) => {
                    return Ok(Err(Refused::Unsettled(file)));
                }
                Some(ops::Undone::Clashes(held)) => {
                    let version = match held.marked(r)? {
                        Some(text) => {
                            let (id, mode) = ops::content_entry(r, tip, &file, text.as_bytes())?;
                            // The reverted commit may have changed whether it can run.
                            let modes = [held.mine, held.base, held.theirs];
                            let mode = match modes.map(|entry| entry.map(|(_, mode)| mode)) {
                                [Some(mine), Some(base), Some(theirs)] if mine == base => theirs,
                                _ => mode,
                            };
                            Some((id, mode))
                        }
                        None => held.mine,
                    };
                    clash = Some(held);
                    Some(version)
                }
                None => None,
            }
        } else {
            None
        };
        let Some(version) = version else {
            return Ok(Err(Refused::NoSuchVersion));
        };
        // Restoring the file ends its conflict, also where that changes nothing else.
        let ends = !undo && open.held(r)?.iter().any(|held| held.path == file);
        if clash.is_none() && !ends && ops::file_entry(r, tip, &file)? == version {
            return Ok(Ok(((file, None), open.into())));
        }
        if undo
            && ops::in_the_way(r, tip, &file)?
                .iter()
                .any(|(path, _)| *path != file)
        {
            return Ok(Err(Refused::InTheWay(file)));
        }
        let to = ops::put_back(r, open, &[(file.clone(), version)], &author)?;
        // One that it had stays, unless the whole file is replaced.
        let had = open.all_held(r)?.into_iter().filter(|_| undo);
        let to = match clash.or(had.into_iter().find(|held| held.path == file)) {
            Some(held) => to.with_held(r, held)?,
            None => to,
        };
        let unsettled = ops::unsettled_files(r, to)?;
        let conflict = unsettled.into_iter().find(|u| undo && u.path == file);
        Ok(Ok(((file, conflict), to.into())))
    };
    let ((path, conflict), amended) =
        match amend(&state, (&session, &repo), &access.user, seen, decide).await? {
            Ok(restored) => restored,
            Err(Refused::NoSuchVersion) => return Err(ApiError::NotFound),
            Err(Refused::Unsettled(path)) => {
                return Err(ApiError::Conflict(json!({
                    "error": format!("{path} has a conflict to fix first. Nothing was changed."),
                    "path": path,
                })));
            }
            Err(Refused::InTheWay(path)) => {
                return Err(ApiError::Conflict(json!({
                    "error": format!("Newer files are where {path} was. Nothing was changed."),
                    "path": path,
                })));
            }
        };
    match amended {
        Amended::Done(done) => {
            let kept = done.kept(&path);
            let notice = json!({
                "type": if undo { "undone" } else { "restored" },
                "path": path,
                "by": { "id": access.user.id, "name": access.user.name },
                "saved": kept,
                "conflict": conflict.is_some(),
            });
            state.collab.notify(session.id, notice.to_string()).await;
            let open = done.open.to_string();
            Ok(Json(
                json!({ "path": path, "saved": kept, "changed": true, "conflict": conflict, "open_commit": open }),
            ))
        }
        Amended::Unchanged => Ok(Json(
            json!({ "path": path, "saved": null, "changed": false, "conflict": null }),
        )),
        Amended::Changed(changed) => Err(ApiError::Conflict(json!({
            "error": "this file has changed since you opened that version",
            "path": path,
            "changed": changed,
        }))),
    }
}

#[derive(Deserialize)]
struct Discard {
    path: String,
    /// As in `Restore`.
    seen: Option<String>,
}

/// The session hasn't changed the file.
struct NotAChange;

/// Drops the session's uncommitted changes to one file, putting it back to
/// the default branch's version: an added file goes away, a deleted one comes
/// back. What is dropped is saved first, like a restore, and everyone in the
/// session is told.
async fn discard_file(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<Discard>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let path = clean_path(&request.path)?;
    let seen = seen_commit(request.seen.as_deref())?;
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let author = author(&access.user);
    let file = path.clone();
    let decide = move |r: &Repository, open: Open| {
        let changed = ops::changed_files(r, open.base, open.id)?;
        let has_conflict = open.held(r)?.iter().any(|held| held.path == file);
        if !has_conflict && !changed.iter().any(|f| f.path == file) {
            return Ok(Err(NotAChange));
        }
        let renames = ops::renames(r, open.base, open.id)?;
        let paths = ops::with_both_sides(vec![file], &renames);
        // A renamed file goes back to its old name.
        let renamed = renames.into_iter().find(|(_, to)| paths.contains(to));
        let mut amend = Amend::from(ops::discard(r, open, &paths, &author)?);
        if let Some((from, to)) = renamed.clone() {
            amend.renamed.insert(to, Document::MovedTo(from));
        }
        Ok(Ok(((paths, renamed.map(|(from, _)| from)), amend)))
    };
    let discarded = amend(&state, (&session, &repo), &access.user, seen, decide).await?;
    let nothing = json!({ "discarded": false, "saved": null, "from": null });
    let Ok(((paths, renamed_from), amended)) = discarded else {
        return Ok(Json(nothing));
    };
    let done = match amended {
        Amended::Done(done) => done,
        Amended::Unchanged => return Ok(Json(nothing)),
        Amended::Changed(changed) => {
            return Err(ApiError::Conflict(json!({
                "error": "this file has changed since you looked at it",
                "path": path,
                "changed": changed,
            })));
        }
    };
    let kept = paths.iter().find_map(|path| done.kept(path));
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
    let author = author(&access.user);

    let decide = move |r: &Repository, open: Open| {
        let mut files = Vec::new();
        for file in ops::changed_files(r, open.id, commit)? {
            let then = ops::file_entry(r, commit, &file.path)?;
            files.push((file.path, then));
        }
        let mut to = ops::put_back(r, open, &files, &author)?;
        for held in to.held(r)? {
            to = to.without_held(r, &held.path)?;
        }
        Ok(Ok::<_, Infallible>(((), to.into())))
    };
    let Ok(((), amended)) = amend(&state, (&session, &repo), &access.user, seen, decide).await?;
    let done = match amended {
        Amended::Done(done) => done,
        Amended::Unchanged => return Ok(Json(json!({ "files": [] }))),
        Amended::Changed(changed) => {
            return Err(ApiError::Conflict(json!({
                "error": "these files have changed since you opened that version",
                "changed": changed,
            })));
        }
    };
    let files: Vec<serde_json::Value> = done
        .paths
        .iter()
        .map(|path| json!({ "path": path, "saved": done.kept(path) }))
        .collect();
    let notice = json!({
        "type": "restored_all",
        "commit": request.commit,
        "by": { "id": access.user.id, "name": access.user.name },
        "files": files,
    });
    state.collab.notify(session.id, notice.to_string()).await;
    Ok(Json(json!({ "files": files })))
}
