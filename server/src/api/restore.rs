//! Putting a session's files back to an earlier version.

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
    amend::amend,
    author, bad,
    browse::{commit_now, in_history, session_ids},
    clean_path, flushed, has_others, session,
};
use crate::{
    AppState,
    auth::perms::{Access, Read, Write},
    git::ops::{self, Author, FileIds, Open},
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
    let (_, open) = flushed(&state, &access.workspace, session_id).await?;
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

/// A session's open commit, and the history that its files had other names in.
struct Names<'r> {
    r: &'r Repository,
    /// The default branch's newest commit.
    head: Oid,
    open: Open,
    files: FileIds,
}

impl<'r> Names<'r> {
    fn new(r: &'r Repository, branch: &str, open: Open) -> anyhow::Result<Self> {
        Ok(Self {
            r,
            head: ops::branch_head(r, branch)?,
            open,
            files: open.file_ids(r)?,
        })
    }

    fn in_history(&self, commit: Oid) -> bool {
        in_history(self.r, self.head, commit)
    }

    /// The name that `file`, as it was called in the version from `source` or is
    /// called now, has in the session. `file` itself if there is no telling.
    /// With `is_old` it is the one from the version, which another file may have
    /// got since.
    fn now(&self, source: Oid, file: String, is_old: bool) -> anyhow::Result<String> {
        let is_here = |name: &str| anyhow::Ok(self.entry(name)?.is_some());
        if !is_old && is_here(&file)? {
            return Ok(file);
        }
        let Some(name) = ops::name_since(self.r, self.head, source, &file)? else {
            return Ok(file);
        };
        let now = self.files.from(&name).and_then(|id| self.files.path(id));
        let name = now.map_or(name.clone(), str::to_owned);
        Ok(if is_here(&name)? { name } else { file })
    }

    /// The session's file at `path`.
    fn entry(&self, path: &str) -> anyhow::Result<Option<ops::Entry>> {
        ops::file_entry(self.r, self.open.id, path)
    }

    /// The version of the session's `file` at `commit`, where it may have been
    /// called `asked` or something else again.
    fn entry_at(
        &self,
        commit: Oid,
        asked: &str,
        file: &str,
        sessions: &[Uuid],
    ) -> anyhow::Result<Option<ops::Entry>> {
        let names = self.files.at(file).and_then(|id| self.files.names(id));
        let name = names
            .and_then(|names| names.base.as_deref())
            .unwrap_or(file);
        if !self.in_history(commit) {
            let Some(replaced) = ops::replaced(self.r, sessions, commit)? else {
                return Ok(None);
            };
            let path = if replaced.has(asked) { asked } else { name };
            return replaced.entry(self.r, path, self.open.id, file);
        }
        if let Some(entry) = ops::file_entry(self.r, commit, asked)? {
            return Ok(Some(entry));
        }
        match ops::name_at(self.r, self.head, commit, name)? {
            Some(name) => ops::file_entry(self.r, commit, &name),
            None => Ok(None),
        }
    }
}

/// The open commit with `file` as in `version`, which ends its conflict.
fn with_version(
    names: &Names,
    file: &str,
    version: ops::Entry,
    author: &Author,
) -> anyhow::Result<Open> {
    let (r, open) = (names.r, names.open);
    let has_conflict = open.held(r)?.iter().any(|held| held.path == file);
    if !has_conflict && names.entry(file)? == Some(version) {
        return Ok(open);
    }
    ops::put_back(r, open, &[(file.to_owned(), Some(version))], author)
}

/// The open commit without what `commit` changed in `file`, or only without
/// `change`. `path` is the file's name in that commit. Where it was edited
/// since, the file gets a conflict, which is the other half of the answer.
fn with_undone(
    names: &Names,
    file: &str,
    (commit, path): (Oid, &str),
    change: Option<ops::ChangedLines>,
    author: &Author,
) -> Result<(Open, Option<ops::Unsettled>), ApiError> {
    let (r, open) = (names.r, names.open);
    if !names.in_history(commit) {
        return Err(ApiError::NotFound);
    }
    let undone = ops::undo(r, commit, path, change, open.id, file)?.ok_or(ApiError::NotFound)?;
    let (version, clash) = match undone {
        ops::Undone::To(version) => (version, None),
        ops::Undone::Clashes(held) => {
            // It has a conflict to settle before it gets another.
            if open.held(r)?.iter().any(|held| held.path == file) {
                return Err(ApiError::Conflict(json!({
                    "error": format!("{file} has a conflict to fix first. Nothing was changed."),
                    "path": file,
                })));
            }
            (marked(names, file, &held)?, Some(held))
        }
    };
    if clash.is_none() && names.entry(file)? == version {
        return Ok((open, None));
    }
    // Bringing the file back would remove others, made since.
    if has_others(r, open, file, file)? {
        return Err(ApiError::Conflict(json!({
            "error": format!("Newer files are where {file} was. Nothing was changed."),
            "path": file,
        })));
    }
    let mut to = ops::put_back(r, open, &[(file.to_owned(), version)], author)?;
    // A conflict that it had stays.
    let had = open.all_held(r)?.into_iter().find(|held| held.path == file);
    if let Some(held) = clash.or(had) {
        to = to.with_held(r, held)?;
    }
    let mut unsettled = ops::unsettled_files(r, to)?.into_iter();
    Ok((to, unsettled.find(|u| u.path == file)))
}

/// The session's `file` with the conflict `held` in its text, or as it is if it
/// can't have markers.
fn marked(names: &Names, file: &str, held: &ops::Held) -> anyhow::Result<Option<ops::Entry>> {
    let Some(text) = held.marked(names.r)? else {
        return Ok(held.mine);
    };
    let (id, mode) = ops::content_entry(names.r, names.open.id, file, text.as_bytes())?;
    // The reverted commit may have changed whether it can run.
    let modes = [held.mine, held.base, held.theirs].map(|entry| entry.map(|(_, mode)| mode));
    let mode = match modes {
        [Some(mine), Some(base), Some(theirs)] if mine == base => theirs,
        _ => mode,
    };
    Ok(Some((id, mode)))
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
    let (_, repo, _) = session(&state, workspace, session_id).await?;
    let (author, branch) = (author(&access.user), workspace.default_branch.clone());
    let sessions = session_ids(&state, workspace).await?;

    let decide = move |r: &Repository, open: Open| {
        let names = Names::new(r, &branch, open)?;
        let file = match (into, of) {
            (Some(into), _) => into,
            // A saved copy has the name the file had in the session.
            (None, Some((at, name))) => names.now(at, name, names.in_history(at))?,
            (None, None) => names.now(commit, path.clone(), undo)?,
        };
        let (to, conflict) = if undo {
            with_undone(&names, &file, (commit, &path), change, &author)?
        } else {
            let version = names.entry_at(commit, &path, &file, &sessions)?;
            let version = version.ok_or(ApiError::NotFound)?;
            (with_version(&names, &file, version, &author)?, None)
        };
        Ok(((file, conflict), to.into()))
    };
    let ((path, conflict), amended) =
        amend(&state, (session_id, &repo), &access.user, seen, decide).await?;
    let done = amended.done(json!({
        "error": "this file has changed since you opened that version",
        "path": path,
    }))?;
    let Some(done) = done else {
        return Ok(Json(
            json!({ "path": path, "saved": null, "changed": false, "conflict": null }),
        ));
    };
    let kept = done.kept(&path);
    let notice = json!({
        "type": if undo { "undone" } else { "restored" },
        "path": path,
        "by": { "id": access.user.id, "name": access.user.name },
        "saved": kept,
        "conflict": conflict.is_some(),
    });
    state.collab.notify(session_id, notice.to_string()).await;
    let open = done.open.to_string();
    Ok(Json(
        json!({ "path": path, "saved": kept, "changed": true, "conflict": conflict, "open_commit": open }),
    ))
}

#[derive(Deserialize)]
struct Discard {
    path: String,
    /// As in `Restore`.
    seen: Option<String>,
}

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
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    let author = author(&access.user);
    let file = path.clone();
    let decide = move |r: &Repository, open: Open| {
        let files = ops::Uncommitted::read(r, open)?;
        let has_conflict = open.held(r)?.iter().any(|held| held.path == file);
        let Some(id) = files.ids.find(&file) else {
            return Ok(((Vec::new(), None), open.without_held(r, &file)?.into()));
        };
        if !has_conflict && !files.changed().contains(&id) {
            return Ok(((Vec::new(), None), open.into()));
        }
        let to = ops::discard(r, open, id, &author)?.map_err(|path| {
            ApiError::Conflict(json!({
                "error": format!("There is a new file at {path}. Move it first. Nothing was changed."),
                "path": path,
            }))
        })?;
        let names = files.ids.names(id);
        let paths = names.map(|names| names.all().map(str::to_owned).collect());
        // A renamed file goes back to its old name.
        let from = names.and_then(|names| Some(names.renamed()?.0.to_owned()));
        Ok(((paths.unwrap_or_default(), from), to.into()))
    };
    let ((paths, renamed_from), amended): ((Vec<String>, _), _) =
        amend(&state, (session_id, &repo), &access.user, seen, decide).await?;
    let done = amended.done(json!({
        "error": "this file has changed since you looked at it",
        "path": path,
    }))?;
    let Some(done) = done else {
        return Ok(Json(
            json!({ "discarded": false, "saved": null, "from": null }),
        ));
    };
    let kept = paths.iter().find_map(|path| done.kept(path));
    let notice = json!({
        "type": "discarded",
        "path": path,
        "from": renamed_from,
        "by": { "id": access.user.id, "name": access.user.name },
        "saved": kept,
    });
    state.collab.notify(session_id, notice.to_string()).await;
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
    let (_, repo, _) = session(&state, workspace, session_id).await?;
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
        Ok(((), to.into()))
    };
    let ((), amended) = amend(&state, (session_id, &repo), &access.user, seen, decide).await?;
    let done = amended.done(json!({
        "error": "these files have changed since you opened that version",
    }))?;
    let Some(done) = done else {
        return Ok(Json(json!({ "files": [] })));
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
    state.collab.notify(session_id, notice.to_string()).await;
    Ok(Json(json!({ "files": files })))
}
