//! Workspaces, and the collaboration sessions people edit them in.
//!
//! A session's edits live on a hidden ref (`refs/editor/sessions/<id>`) as
//! autosave commits. Committing squashes them onto the default branch as one
//! commit by the person, and pushes it.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use git2::Oid;
use serde::{Deserialize, Serialize};
use serde_json::json;
use time::OffsetDateTime;
use uuid::Uuid;

use super::ApiError;
use crate::{
    AppState,
    auth::{
        self, CurrentUser,
        perms::{self, Access, Manage, Read, Role, Workspace, Write},
    },
    collab::{Connection, Out, Reset, SessionCtx},
    db::{self, EditSession, User},
    git::{
        RepoHandle,
        ops::{self, Author, Change, ChangedFile, Resolved, Squash, TreeEntry},
    },
    sync,
    typst::{
        export,
        process::{self, Failure, Task},
    },
};

/// Uploads (images, fonts) go through the same route as text.
const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
/// How often a commit is retried when someone else pushes at the same moment.
const PUSH_ATTEMPTS: usize = 3;
/// How long opening the default branch waits to hear from the remote.
const BROWSE_FETCH: Duration = Duration::from_secs(5);
/// How much of the changes a commit description is drafted from.
const MAX_DRAFT_BYTES: usize = 24 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/workspaces", get(list).post(create))
        .route("/api/w/{workspace}", get(show).patch(change_settings))
        .route("/api/w/{workspace}/main", get(main_files))
        .route("/api/w/{workspace}/main/search", get(main_search))
        .route("/api/w/{workspace}/main/pdf", get(main_pdf))
        .route(
            "/api/w/{workspace}/main/jump/source",
            post(main_jump_to_source),
        )
        .route("/api/w/{workspace}/main/jump/page", post(main_jump_to_page))
        .route(
            "/api/w/{workspace}/main/jump/prepare",
            post(main_prepare_jumps),
        )
        .route("/api/w/{workspace}/history", get(history))
        .route("/api/w/{workspace}/log", get(log))
        .route("/api/w/{workspace}/log/people", get(log_people))
        .route("/api/w/{workspace}/log/paths", get(log_paths))
        .route("/api/w/{workspace}/log/{entry}", get(log_entry))
        .route("/api/w/{workspace}/saved/{version}", get(workspace_saved))
        .route("/api/w/{workspace}/history/{commit}/files", get(files_at))
        .route("/api/w/{workspace}/history/{commit}/search", get(search_at))
        .route("/api/w/{workspace}/history/{commit}/pdf", get(pdf_at))
        .route(
            "/api/w/{workspace}/history/{commit}/jump/source",
            post(jump_to_source_at),
        )
        .route(
            "/api/w/{workspace}/history/{commit}/jump/page",
            post(jump_to_page_at),
        )
        .route(
            "/api/w/{workspace}/history/{commit}/jump/prepare",
            post(prepare_jumps_at),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/restore-all",
            post(restore_all),
        )
        .route(
            "/api/w/{workspace}/history/{commit}/files/{*path}",
            get(read_file_at),
        )
        .route("/api/w/{workspace}/sessions", post(start_session))
        .route(
            "/api/w/{workspace}/sessions/{session}",
            get(show_session).delete(discard_session),
        )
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
        .route("/api/w/{workspace}/sessions/{session}/ws", get(live))
        .route("/api/w/{workspace}/sessions/{session}/pdf", get(export_pdf))
        .route("/api/w/{workspace}/sessions/{session}/search", get(search))
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/source",
            post(jump_to_source),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/page",
            post(jump_to_page),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/prepare",
            post(prepare_jumps),
        )
        .route("/api/w/{workspace}/sessions/{session}/rename", post(rename))
        .route(
            "/api/w/{workspace}/sessions/{session}/duplicate",
            post(duplicate),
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
        .route(
            "/api/w/{workspace}/sessions/{session}/saved",
            get(saved_versions),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/saved/{version}",
            get(saved_version),
        )
        .route("/api/w/{workspace}/sessions/{session}/commit", post(commit))
        .route(
            "/api/w/{workspace}/sessions/{session}/draft",
            post(draft_description),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/resolve",
            post(resolve),
        )
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct WorkspaceList {
    workspaces: Vec<db::WorkspaceSummary>,
    can_create: bool,
}

async fn list(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
) -> Result<Json<WorkspaceList>, ApiError> {
    Ok(Json(WorkspaceList {
        workspaces: db::workspaces_for(&state.db, &user).await?,
        can_create: may_create(&state, &user),
    }))
}

/// Workspaces are created by members of the configured admin group.
fn may_create(state: &AppState, user: &User) -> bool {
    state
        .config
        .admin_group
        .as_ref()
        .is_some_and(|group| user.groups.0.contains(group))
}

#[derive(Deserialize)]
struct NewWorkspace {
    /// `owner/name` on GitHub.
    repo: String,
    default_branch: Option<String>,
}

async fn create(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(new): Json<NewWorkspace>,
) -> Result<StatusCode, ApiError> {
    if !may_create(&state, &user) {
        return Err(ApiError::Forbidden);
    }
    let default_branch = new.default_branch.as_deref().unwrap_or("main");
    let Some(name) = repo_name(&new.repo) else {
        return Err(bad("the repository should look like owner/name"));
    };

    // A mistake here would only show once someone opens the workspace.
    match state.repos.check(&new.repo, default_branch).await {
        Ok(ops::Remote::Ready) => {}
        Ok(ops::Remote::Empty) => {
            return Err(bad(
                "the repository is empty: push a first commit to it, then try again",
            ));
        }
        Ok(ops::Remote::NoSuchBranch) => {
            return Err(bad(&format!(
                "the repository has no branch called {default_branch}"
            )));
        }
        Err(e) => {
            let Some(reason) = e.downcast_ref::<ops::RemoteError>() else {
                return Err(e.into());
            };
            return Err(bad(&reason.to_string()));
        }
    }

    // The creator keeps admin through their own row; staff get edit through the
    // configured group. Finer rules later are more rows, not more code.
    let mut roles = vec![("user", user.id.as_str(), "admin")];
    if let Some(group) = &state.config.admin_group {
        roles.push(("group", group, "admin"));
    }
    if let Some(group) = &state.config.staff_group {
        roles.push(("group", group, "edit"));
    }
    let created = db::create_workspace(
        &state.db,
        db::NewWorkspace {
            repo: &new.repo,
            default_branch,
            created_by: &user.id,
            roles,
        },
    )
    .await?;
    if !created {
        return Err(ApiError::Conflict(json!({
            "error": format!("there is already a workspace called {name}")
        })));
    }
    Ok(StatusCode::CREATED)
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct WorkspaceView {
    #[serde(flatten)]
    workspace: Workspace,
    role: Role,
    sessions: Vec<SessionSummary>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct SessionSummary {
    #[serde(flatten)]
    session: EditSession,
    /// The files it has changed, so people can tell sessions apart.
    changed: Vec<String>,
}

async fn show(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<WorkspaceView>, ApiError> {
    let open = db::open_sessions(&state.db, access.workspace.id).await?;
    let sessions = if open.is_empty() {
        Vec::new()
    } else {
        let repo = repo(&state, &access.workspace).await?;
        let mut with_renames = Vec::new();
        for session in open {
            let renames = db::session_renames(&state.db, session.id).await?;
            with_renames.push((session, renames));
        }
        repo.run(move |r| {
            with_renames
                .into_iter()
                .map(|(session, renames)| {
                    // A session whose ref can't be read is still listed.
                    let changed = (|| -> anyhow::Result<Vec<String>> {
                        let tip = ops::ref_head(r, &session.branch)?;
                        let recorded = Oid::from_str(&session.base_commit)?;
                        let base = ops::session_base(r, recorded, tip)?;
                        let changed = ops::changed_files(r, base, tip)?;
                        Ok(ops::with_renames(changed, &renames)
                            .into_iter()
                            .map(|f| f.path)
                            .collect())
                    })()
                    .unwrap_or_default();
                    Ok(SessionSummary { session, changed })
                })
                .collect()
        })
        .await?
    };
    Ok(Json(WorkspaceView {
        sessions,
        workspace: access.workspace,
        role: access.role,
    }))
}

#[derive(Deserialize)]
struct Settings {
    draft_descriptions: bool,
}

async fn change_settings(
    State(state): State<AppState>,
    access: Access<Manage>,
    Json(settings): Json<Settings>,
) -> Result<StatusCode, ApiError> {
    db::set_draft_descriptions(&state.db, access.workspace.id, settings.draft_descriptions).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct NewSession {
    title: Option<String>,
}

/// Edit: joins the workspace's open session, or starts one if there is none.
/// Two people pressing Edit at once land in the same session.
async fn start_session(
    State(state): State<AppState>,
    access: Access<Write>,
    Json(new): Json<NewSession>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    // One workspace, one session for now. Nothing else assumes it: the lock
    // only makes "is there one already?" and "start one" a single step.
    let mut lock = db::lock_sessions(&state.db, workspace.id).await?;
    if let Some(open) = db::open_sessions(&mut *lock, workspace.id).await?.first() {
        return Ok(Json(json!({ "id": open.id, "created": false })));
    }

    let repo = repo(&state, workspace).await?;
    let branch = workspace.default_branch.clone();
    let id = Uuid::new_v4();
    let refname = ops::session_ref(&id.to_string());

    let base = {
        let refname = refname.clone();
        let token = repo.token().await?;
        repo.run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            let base = ops::branch_head(r, &branch)?;
            ops::set_ref(r, &refname, base, "start session")?;
            Ok(base)
        })
        .await?
    };

    let title = new
        .title
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| format!("Edit {}", workspace.name));
    db::create_edit_session(
        &mut *lock,
        id,
        workspace.id,
        &title,
        &base.to_string(),
        &refname,
        &access.user.id,
    )
    .await?;
    lock.commit().await.map_err(anyhow::Error::from)?;
    Ok(Json(json!({ "id": id, "created": true })))
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct SessionView {
    #[serde(flatten)]
    session: EditSession,
    files: Vec<TreeEntry>,
    /// What committing would change on the default branch.
    changes: Vec<ChangedFile>,
    /// Files also changed on the default branch that don't merge; they block
    /// committing them.
    conflicts: Vec<ConflictView>,
    /// Files whose conflict was settled and that haven't been committed since.
    /// They can be committed even when they are no longer in `changes` (the
    /// default branch's version was taken): the commit records both sides.
    settled: Vec<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct ConflictView {
    #[serde(flatten)]
    conflict: ops::Conflict,
    /// Who in the session edited the file since it was last committed, latest
    /// first: whose lines `mine` holds. Not known line by line.
    edited_by: Vec<db::FileEditor>,
}

async fn show_session(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<SessionView>, ApiError> {
    let (mut session, repo, recorded) = session(&state, &access.workspace, session_id).await?;
    let refname = session.branch.clone();
    let branch = access.workspace.default_branch.clone();
    let renames = db::session_renames(&state.db, session.id).await?;
    let (base, files, changes, conflicts) = {
        let renames = renames.clone();
        repo.run(move |r| {
            let tip = ops::ref_head(r, &refname)?;
            let base = ops::session_base(r, recorded, tip)?;
            Ok((
                base,
                ops::list_files(r, tip)?,
                ops::with_renames(ops::changed_files(r, base, tip)?, &renames),
                ops::conflicts(r, &branch, base, tip, &renames)?,
            ))
        })
        .await?
    };
    session.base_commit = base.to_string();
    let mut views = Vec::new();
    for conflict in conflicts {
        // A renamed file's edits are recorded under its new name.
        let mut edited_by = db::file_editors(&state.db, session.id, &conflict.path)
            .await?
            .1;
        for (_, to) in renames.iter().filter(|(from, _)| *from == conflict.path) {
            edited_by.extend(db::file_editors(&state.db, session.id, to).await?.1);
        }
        views.push(ConflictView {
            conflict,
            edited_by,
        });
    }
    let settled = db::settled_conflicts(&state.db, session.id)
        .await?
        .into_iter()
        .map(|file| file.path)
        .collect();
    Ok(Json(SessionView {
        session,
        files,
        changes,
        conflicts: views,
        settled,
    }))
}

async fn discard_session(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let (ctx, db, session_id) = (ctx(&session, &repo), state.db.clone(), session.id);
    let (workspace_id, user_id) = (access.workspace.id, access.user.id.clone());
    // In a task of its own, so that it is seen through even if the request is
    // dropped: a closed session with people still in it would lose their edits.
    tokio::spawn(async move {
        // Not while a commit is under way, which needs the session until it is done.
        // If the latest edits can't be saved first, the session stays as it is.
        let closed = state
            .collab
            .exclusive(&ctx, move || async move {
                let closed: anyhow::Result<()> = async {
                    // As with one file, what is dropped can still be put back.
                    let session = db::open_session(&db, workspace_id, session_id)
                        .await?
                        .ok_or_else(|| anyhow::anyhow!("the session was closed"))?;
                    let base = Oid::from_str(&session.base_commit)?;
                    let renames = db::session_renames(&db, session_id).await?;
                    let refname = session.branch.clone();
                    let dropped = repo
                        .run(move |r| {
                            let tip = ops::ref_head(r, &refname)?;
                            let mut dropped = Vec::new();
                            let changed = ops::changed_files(r, base, tip)?;
                            for file in ops::with_renames(changed, &renames) {
                                if let Some(content) = ops::read_file(r, tip, &file.path)? {
                                    // A renamed file goes back to its old name.
                                    dropped.push((file.from.unwrap_or(file.path), content));
                                }
                            }
                            Ok(dropped)
                        })
                        .await?;
                    for (path, content) in &dropped {
                        db::save_version(&db, session_id, path, content, &user_id).await?;
                    }
                    db::close_session(&db, session_id).await?;
                    repo.run(move |r| ops::delete_ref(r, &session.branch)).await
                }
                .await;
                (closed, None)
            })
            .await?;
        // Cuts off whoever is connected; their browsers find the session gone.
        state.collab.close(session_id).await;
        closed
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(StatusCode::NO_CONTENT)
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

#[derive(Deserialize)]
struct FileQuery {
    path: String,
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
    NoSuchVersion,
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
                        let tip = ops::ref_head(r, &refname)?;
                        let is_here = |path: &str| -> anyhow::Result<bool> {
                            Ok(ops::file_entry(r, tip, path)?.is_some())
                        };
                        if is_here(&file)? {
                            return Ok(file);
                        }
                        let head = ops::branch_head(r, &branch)?;
                        let Some(name) = ops::name_since(r, head, source.ok(), &file)? else {
                            return Ok(file);
                        };
                        let mut moved = renames.into_iter().filter(|(from, _)| *from == name);
                        let name = match (moved.next(), moved.next()) {
                            (None, _) => name,
                            (Some((_, to)), None) => to,
                            // Another file got the name and moved too: no telling which is it.
                            _ => return Ok(file),
                        };
                        Ok(if is_here(&name)? { name } else { file })
                    })
                    .await?
                };
                let version = match source {
                    Ok(commit) => {
                        let file = file.clone();
                        repo.run(move |r| {
                            // Only history, as in `read_file_at`.
                            let head = ops::branch_head(r, &branch)?;
                            if commit != head
                                && !r.graph_descendant_of(head, commit).unwrap_or(false)
                            {
                                return Ok(None);
                            }
                            if let Some(entry) = ops::file_entry(r, commit, &asked)? {
                                return Ok(Some(entry));
                            }
                            let renamed = renames.iter().find(|(_, to)| *to == file);
                            let name = renamed.map_or(&file, |(from, _)| from);
                            match ops::name_at(r, head, commit, name)? {
                                Some(name) => ops::file_entry(r, commit, &name),
                                None => Ok(None),
                            }
                        })
                        .await?
                    }
                    Err(saved) => {
                        match db::saved_version_content(&db, workspace_id, saved).await? {
                            Some(content) => {
                                let (refname, file) = (refname.clone(), file.clone());
                                repo.run(move |r| {
                                    let tip = ops::ref_head(r, &refname)?;
                                    ops::content_entry(r, tip, &file, &content).map(Some)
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
                if let (Some(as_of), false) = (request.as_of, request.force) {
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
                if current == Some(version) {
                    return Ok(Restored::Unchanged { path: file });
                }
                let (mut kept, mut removed) = (None, Vec::new());
                let by = std::slice::from_ref(&user_id);
                for (path, content) in &replaced {
                    let saved = db::save_version(&db, session_id, path, content, &user_id).await?;
                    if *path == file {
                        kept = Some(saved);
                    } else {
                        db::record_file_edits(&db, session_id, path, by).await?;
                        removed.push(path.clone());
                    }
                }
                let files = [(file.clone(), Some(version))];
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
            let by = std::slice::from_ref(&access.user.id);
            db::record_file_edits(&state.db, session.id, &path, by).await?;
            let notice = json!({
                "type": "restored",
                "path": path,
                "by": { "id": access.user.id, "name": access.user.name },
                "saved": kept,
            });
            state.collab.notify(session.id, notice.to_string()).await;
            Ok(Json(json!({ "path": path, "saved": kept })))
        }
        Restored::Unchanged { path } => Ok(Json(json!({ "path": path, "saved": null }))),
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
                let session = db::open_session(&db, workspace_id, session_id)
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("the session was closed"))?;
                let base = Oid::from_str(&session.base_commit)?;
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
struct SavedQuery {
    path: Option<String>,
}

/// What restores in this session replaced, newest first.
async fn saved_versions(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<SavedQuery>,
) -> Result<Json<Vec<db::SavedVersion>>, ApiError> {
    let path = query.path.as_deref().map(clean_path).transpose()?;
    let (session, _, _) = session(&state, &access.workspace, session_id).await?;
    Ok(Json(
        db::saved_versions(&state.db, session.id, path.as_deref()).await?,
    ))
}

async fn saved_version(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id, version)): Path<(String, Uuid, Uuid)>,
) -> Result<Response, ApiError> {
    session(&state, &access.workspace, session_id).await?;
    let content = db::saved_version_content(&state.db, access.workspace.id, version)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
}

/// The session's websocket: live edits and cursors for the files a browser
/// has open, and a nudge whenever the file tree changes.
async fn live(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    // Browsers send cookies on cross-site websocket handshakes; only our own pages may connect.
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if origin != Some(state.config.public_url.as_str()) {
        return Err(ApiError::Forbidden);
    }
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let can_edit = access.role >= Role::Edit;
    let connection = state
        .collab
        .join(&ctx(&session, &repo), access.user.clone(), can_edit)
        .await?;
    let still = Allowed {
        state: state.clone(),
        headers,
        user_id: access.user.id,
        workspace_id: access.workspace.id,
        role: access.role,
    };
    let timeout = state.config.live_timeout;
    Ok(upgrade
        .max_message_size(MAX_FILE_BYTES)
        .on_upgrade(move |socket| relay(socket, connection, timeout, still)))
}

/// How often an open websocket checks that its person may still be there.
const ACCESS_RECHECK: Duration = Duration::from_secs(5);

/// What a websocket was opened with, to check again while it stays open.
struct Allowed {
    state: AppState,
    headers: HeaderMap,
    user_id: String,
    workspace_id: Uuid,
    role: Role,
}

impl Allowed {
    /// Resolves once access is lost. Checks in a task of its own, so a slow
    /// identity provider doesn't hold up typing and a closing socket doesn't
    /// cut a group recheck short.
    fn watch(self) -> tokio::sync::oneshot::Receiver<()> {
        let (mut lost, lost_access) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(ACCESS_RECHECK) => {}
                    _ = lost.closed() => return,
                }
                if !self.still().await {
                    let _ = lost.send(());
                    return;
                }
            }
        });
        lost_access
    }

    /// Whether the same person is still signed in with at least the same
    /// role. A browser that lost some access reconnects and is let in with
    /// what it has now, if anything.
    async fn still(&self) -> bool {
        let user = match auth::signed_in(&self.state, &self.headers).await {
            Ok(Some(user)) if user.id == self.user_id => user,
            Ok(_) => return false,
            // Unknown, as during a database outage: keep the socket.
            Err(_) => return true,
        };
        match perms::role(&self.state.db, &user, self.workspace_id).await {
            Ok(role) => role.is_some_and(|role| role >= self.role),
            Err(_) => true,
        }
    }
}

/// A browser's heartbeat and the answer to it. A socket alone can take
/// minutes to notice that the network went away, in either direction.
const PING: &str = "ping";
const PONG: &str = "pong";
/// A browser asking whether its edits arrived. Unlike a heartbeat, which must
/// be answered at once, this waits its turn behind them.
const RECEIVED: &str = "received?";

/// What else a browser says, as JSON.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum FromBrowser {
    /// It shows this file now, or none.
    Looking { path: Option<String> },
}

async fn relay(socket: WebSocket, mut connection: Connection, timeout: Duration, allowed: Allowed) {
    let (mut to_browser, mut from_browser) = socket.split();
    let frames = connection.sender();
    let mut heard = tokio::time::Instant::now();
    let mut lost_access = allowed.watch();
    loop {
        tokio::select! {
            _ = &mut lost_access => {
                let _ = to_browser.send(Message::Close(None)).await;
                break;
            }
            out = connection.out.recv() => {
                let message = match out {
                    Some(Out::Binary(bytes)) => Message::Binary(bytes.into()),
                    Some(Out::Text(text)) => Message::Text(text.into_owned().into()),
                    // The session dropped this browser (closed, or it fell behind).
                    None => break,
                };
                if to_browser.send(message).await.is_err() {
                    break;
                }
            }
            message = from_browser.next() => {
                heard = tokio::time::Instant::now();
                match message {
                    Some(Ok(Message::Binary(bytes))) => frames.send(bytes.to_vec()).await,
                    Some(Ok(Message::Text(text))) if text.as_str() == PING => {
                        if to_browser.send(Message::Text(PONG.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(text))) if text.as_str() == RECEIVED => {
                        frames.confirm().await;
                    }
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(FromBrowser::Looking { path }) = serde_json::from_str(text.as_str()) {
                            frames.looking(path.and_then(|p| clean_path(&p).ok())).await;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            },
            // Gone without a goodbye: leave, so others stop seeing their cursor.
            _ = tokio::time::sleep_until(heard + timeout) => break,
        }
    }
}

#[derive(Deserialize)]
struct HistoryQuery {
    /// Only commits that changed this file.
    path: Option<String>,
}

/// What has been committed to the default branch, newest first.
async fn history(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Vec<ops::HistoryEntry>>, ApiError> {
    let path = query.path.as_deref().map(clean_path).transpose()?;
    let (repo, head) = main_fetched(&state, &access.workspace).await?;
    let entries = repo
        .read_history(move |r, _| ops::history(r, head, path.as_deref(), 200))
        .await?;
    Ok(Json(entries))
}

/// A file as it was at a commit on the default branch.
async fn read_file_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit, path)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let path = clean_path(&path)?;
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let content = repo
        .run(move |r| ops::read_file(r, commit, &path))
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

/// Searches the session's text files as they are right now.
async fn search(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = session_now(&state, &access.workspace, session_id).await?;
    let hits = repo
        .run(move |r| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}

#[derive(Deserialize)]
struct PdfQuery {
    /// The file to compile.
    main: String,
    /// The person's time zone, in minutes ahead of UTC, for dates in the document.
    #[serde(default)]
    utc_offset: i16,
}

/// The session as it is right now, edits not yet autosaved included.
async fn session_now(
    state: &AppState,
    workspace: &Workspace,
    session_id: Uuid,
) -> Result<(RepoHandle, Oid), ApiError> {
    let (session, repo, _) = session(state, workspace, session_id).await?;
    state.collab.flush(&ctx(&session, &repo)).await?;
    let refname = session.branch.clone();
    let commit = repo.run(move |r| ops::ref_head(r, &refname)).await?;
    Ok((repo, commit))
}

/// Looks at the remote before showing the default branch. What is here is
/// shown if that fails or takes too long.
async fn fetch_to_browse(workspace: &Workspace, repo: &RepoHandle) {
    let fetched = async {
        let (branch, token) = (workspace.default_branch.clone(), repo.token().await?);
        repo.run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            ops::fetch_others(r, &branch, &token)
        })
        .await
    };
    match tokio::time::timeout(BROWSE_FETCH, fetched).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!("fetching before browsing: {e:#}"),
        Err(_) => tracing::warn!("fetching before browsing takes too long"),
    }
}

/// The default branch with pushes made outside the editor. An open session
/// has it kept up to date in the background; without one, nothing else looks
/// at the remote.
async fn main_fetched(
    state: &AppState,
    workspace: &Workspace,
) -> Result<(RepoHandle, Oid), ApiError> {
    if db::open_sessions(&state.db, workspace.id).await?.is_empty() {
        fetch_to_browse(workspace, &repo(state, workspace).await?).await;
    }
    main_now(state, workspace).await
}

/// The default branch as this server last saw it; fetched first if this
/// server has never seen it.
async fn main_now(state: &AppState, workspace: &Workspace) -> Result<(RepoHandle, Oid), ApiError> {
    let repo = repo(state, workspace).await?;
    let branch = workspace.default_branch.clone();
    let known = {
        let branch = branch.clone();
        repo.run(move |r| Ok(ops::branch_head(r, &branch).ok()))
            .await?
    };
    if let Some(head) = known {
        return Ok((repo, head));
    }
    let token = repo.token().await?;
    let commit = repo
        .run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            ops::branch_head(r, &branch)
        })
        .await?;
    Ok((repo, commit))
}

/// The Typst compiler over the files at `commit`, for a process of its own.
fn typst_request(
    state: &AppState,
    (repo, commit): (RepoHandle, Oid),
    main: String,
    utc_offset: i16,
    task: Task,
) -> process::Request {
    process::Request {
        repo: repo.path().to_owned(),
        packages: state.packages.dir().to_owned(),
        job: process::Job {
            commit: commit.to_string(),
            main,
            utc_offset,
            task,
        },
    }
}

async fn jump<T: serde::de::DeserializeOwned>(
    state: &AppState,
    at: (RepoHandle, Oid),
    main: String,
    task: Task,
) -> Result<T, ApiError> {
    let request = typst_request(state, at, main, 0, task);
    Ok(process::ask(&request, state.config.typst_timeout).await?)
}

impl From<Failure> for ApiError {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Document(diagnostics) => Self::Unprocessable(json!({
                "error": "the document has errors",
                "diagnostics": diagnostics,
            })),
            Failure::Limit(message) => Self::Unprocessable(json!({
                "error": message,
                "diagnostics": [],
            })),
            Failure::Other(e) => e.into(),
        }
    }
}

/// The session as it is right now, compiled to PDF by the server.
async fn export_pdf(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    pdf(&state, at, &query).await
}

async fn pdf(
    state: &AppState,
    at: (RepoHandle, Oid),
    query: &PdfQuery,
) -> Result<Response, ApiError> {
    let main = clean_path(&query.main)?;
    let name = main.rsplit('/').next().unwrap_or(&main);
    let name = name.strip_suffix(".typ").unwrap_or(name).to_owned();
    let request = typst_request(state, at, main, query.utc_offset, Task::Pdf);
    let made = process::pdf(&request, state.config.typst_timeout).await;
    let bytes = match made.map_err(ApiError::from) {
        // A PDF is opened in a tab of its own, so its problems are for a person to read there.
        Err(ApiError::Unprocessable(details)) => {
            return Ok(
                (StatusCode::UNPROCESSABLE_ENTITY, problems(&name, &details)).into_response(),
            );
        }
        made => made?,
    };
    let headers = [
        (header::CONTENT_TYPE, "application/pdf".to_owned()),
        (header::CONTENT_DISPOSITION, disposition(&name)),
    ];
    Ok((headers, bytes).into_response())
}

/// Why there is no PDF, as plain text.
fn problems(name: &str, details: &serde_json::Value) -> String {
    let text = |value: &serde_json::Value| value.as_str().unwrap_or_default().to_owned();
    let mut lines = vec![format!(
        "Couldn't make {name}.pdf: {}.",
        text(&details["error"])
    )];
    for problem in details["diagnostics"].as_array().into_iter().flatten() {
        let place = match (problem["path"].as_str(), problem["line"].as_u64()) {
            (Some(path), Some(line)) => format!("{path}, line {line}: "),
            (Some(path), None) => format!("{path}: "),
            _ => String::new(),
        };
        lines.push(format!("\n{place}{}", text(&problem["message"])));
        for hint in problem["hints"].as_array().into_iter().flatten() {
            lines.push(format!("  Hint: {}", text(hint)));
        }
    }
    lines.join("\n") + "\n"
}

/// Shows the PDF in the browser, to be saved as `name`.
fn disposition(name: &str) -> String {
    // Browsers use `filename*`, which can have any letters; `filename` is for anything older.
    let plain: String = name
        .chars()
        .filter(|c| (c.is_ascii_graphic() || *c == ' ') && *c != '"' && *c != '\\')
        .collect();
    let plain = match plain.trim() {
        "" => "document",
        plain => plain,
    };
    let full = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
    format!("inline; filename=\"{plain}.pdf\"; filename*=UTF-8''{full}.pdf")
}

#[derive(Deserialize)]
struct JumpToSource {
    main: String,
    #[serde(flatten)]
    place: export::PagePlace,
}

/// A click in the preview: which source produced what is there.
async fn jump_to_source(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    source_place(&state, at, request).await
}

async fn source_place(
    state: &AppState,
    at: (RepoHandle, Oid),
    request: JumpToSource,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let main = clean_path(&request.main)?;
    let place = request.place;
    Ok(Json(jump(state, at, main, Task::SourceAt(place)).await?))
}

#[derive(Deserialize)]
struct JumpToPage {
    main: String,
    #[serde(flatten)]
    place: export::SourcePlace,
}

/// The cursor in the editor: where that text is on the pages.
async fn jump_to_page(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    page_place(&state, at, request).await
}

async fn page_place(
    state: &AppState,
    at: (RepoHandle, Oid),
    mut request: JumpToPage,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let main = clean_path(&request.main)?;
    request.place.path = clean_path(&request.place.path)?;
    let place = request.place;
    Ok(Json(jump(state, at, main, Task::PageOf(place)).await?))
}

#[derive(Deserialize)]
struct PrepareJumps {
    main: String,
}

/// Someone may be about to click in the preview: compiles it ahead of that.
async fn prepare_jumps(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    prepare(&state, at, request).await
}

async fn prepare(
    state: &AppState,
    at: (RepoHandle, Oid),
    request: PrepareJumps,
) -> Result<StatusCode, ApiError> {
    let main = clean_path(&request.main)?;
    match jump::<()>(state, at, main, Task::Prepare).await {
        // The preview already shows what is wrong with the document.
        Ok(()) | Err(ApiError::Unprocessable(_)) => Ok(StatusCode::NO_CONTENT),
        Err(e) => Err(e),
    }
}

/// A commit of a branch's history, by its id.
async fn commit_now(
    state: &AppState,
    workspace: &Workspace,
    commit: &str,
) -> Result<(RepoHandle, Oid), ApiError> {
    let commit = Oid::from_str(commit).map_err(|_| ApiError::NotFound)?;
    let (repo, head) = main_now(state, workspace).await?;
    // Only the branches' history, not whatever else the clone holds (sessions' autosaves).
    let known = repo
        .run(move |r| {
            let within =
                |head| commit == head || r.graph_descendant_of(head, commit).unwrap_or(false);
            Ok(within(head)
                || ops::other_branches(r)?
                    .into_iter()
                    .any(|(_, at)| within(at)))
        })
        .await?;
    if !known {
        return Err(ApiError::NotFound);
    }
    Ok((repo, commit))
}

/// The workspace as it was at a commit: the same as `main_files`, back then.
async fn files_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
) -> Result<Json<MainView>, ApiError> {
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let files = repo.run(move |r| ops::list_files(r, commit)).await?;
    Ok(Json(MainView {
        commit: commit.to_string(),
        files,
    }))
}

async fn search_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = commit_now(&state, &access.workspace, &commit).await?;
    let hits = repo
        .run(move |r| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}

async fn pdf_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    pdf(&state, at, &query).await
}

async fn jump_to_source_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    source_place(&state, at, request).await
}

async fn jump_to_page_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    page_place(&state, at, request).await
}

async fn prepare_jumps_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    prepare(&state, at, request).await
}

/// Who did something in the workspace's history. `id` is set when the name
/// in git belongs to someone who has signed in here.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct LogAuthor {
    id: Option<String>,
    name: String,
}

/// One thing that happened in the workspace, as its history lists it.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum LogEntry {
    /// A commit on a branch. One that settled a conflict has `resolved` set.
    Commit {
        /// The commit's id.
        id: String,
        /// The commit before it, to compare against; `null` for the first.
        parent: Option<String>,
        /// Seconds since the Unix epoch.
        #[ts(type = "number")]
        time: i64,
        author: LogAuthor,
        summary: String,
        /// The whole description, for searching.
        #[serde(skip)]
        message: String,
        files: Vec<ChangedFile>,
        /// How many lines it added to and removed from each text file, by path.
        lines: ops::LineCounts,
        resolved: Option<Box<ops::ResolvedConflict>>,
        /// The other branches whose newest commit this is.
        branches: Vec<String>,
        /// Whether it is only on other branches, not on the default one.
        aside: bool,
    },
    /// A file's content kept from just before a restore, a discard or the
    /// settling of a conflict replaced it. Read it at `saved/{id}`.
    Saved {
        id: Uuid,
        #[ts(type = "number")]
        time: i64,
        /// Whose action replaced the content.
        author: LogAuthor,
        summary: String,
        files: Vec<ChangedFile>,
        /// The session it was saved in.
        session: Uuid,
    },
}

impl LogEntry {
    fn time(&self) -> i64 {
        match self {
            LogEntry::Commit { time, .. } | LogEntry::Saved { time, .. } => *time,
        }
    }

    /// Whether each word, in lowercase, is somewhere in the entry.
    fn matches(&self, words: &[String]) -> bool {
        let (id, text, author, files, branches) = match self {
            LogEntry::Commit {
                id,
                message,
                author,
                files,
                branches,
                ..
            } => (id.clone(), message, author, files, branches.as_slice()),
            LogEntry::Saved {
                id,
                summary,
                author,
                files,
                ..
            } => (id.to_string(), summary, author, files, &[][..]),
        };
        let mut texts = vec![text.to_lowercase(), author.name.to_lowercase()];
        texts.extend(branches.iter().map(|name| name.to_lowercase()));
        for file in files {
            texts.push(file.path.to_lowercase());
            texts.extend(file.from.as_ref().map(|from| from.to_lowercase()));
        }
        words
            .iter()
            .all(|word| id.starts_with(word) || texts.iter().any(|text| text.contains(word)))
    }
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct LogPage {
    entries: Vec<LogEntry>,
    /// Every name the file asked about has had; empty when not asking about one.
    names: Vec<String>,
    /// The `offset` of the next page; `null` if this was the last.
    #[ts(type = "number | null")]
    next: Option<usize>,
}

#[derive(Deserialize)]
struct LogQuery {
    /// Only what touched this file, followed back through renames.
    path: Option<String>,
    /// Only what touched something in this folder.
    folder: Option<String>,
    /// Only what this person did, by their id.
    person: Option<String>,
    /// Only what the author with this name did, for people who commit from outside.
    author: Option<String>,
    /// Only entries with each of these words in the description, the author's
    /// name, a changed file's path or the start of the id.
    q: Option<String>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

/// How many commits back the history looks.
const LOG_DEPTH: usize = 5000;

fn commit_entry(commit: ops::LogCommit, ids: &HashMap<String, String>) -> LogEntry {
    LogEntry::Commit {
        author: LogAuthor {
            id: ids.get(&commit.email.to_lowercase()).cloned(),
            name: commit.author,
        },
        id: commit.commit,
        parent: commit.parent,
        time: commit.time,
        summary: commit.summary,
        message: commit.message,
        files: commit.files,
        lines: ops::LineCounts::new(),
        resolved: commit.resolved.map(Box::new),
        branches: Vec::new(),
        aside: false,
    }
}

fn saved_entry(saved: db::SavedEntry) -> LogEntry {
    LogEntry::Saved {
        id: saved.id,
        time: saved.created_at.unix_timestamp(),
        summary: format!("Saved copy of {}", saved.path),
        files: vec![ChangedFile {
            path: saved.path,
            kind: ops::ChangeKind::Modified,
            from: None,
        }],
        author: LogAuthor {
            id: Some(saved.user_id),
            name: saved.user_name,
        },
        session: saved.session_id,
    }
}

/// The email addresses each person commits under here, to their id.
async fn author_ids(state: &AppState) -> Result<HashMap<String, String>, ApiError> {
    let mut ids = HashMap::new();
    for (id, _, email) in db::people(&state.db).await? {
        ids.insert(email_or_placeholder(&id, None).to_lowercase(), id.clone());
        if let Some(email) = email {
            ids.insert(email.to_lowercase(), id);
        }
    }
    Ok(ids)
}

/// Everything that happened in the workspace, newest first, in pages: the
/// branches' commits (only the default one's when filtered) and the saved versions of every session.
async fn log(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<LogQuery>,
) -> Result<Json<LogPage>, ApiError> {
    let path = query.path.as_deref().map(clean_path).transpose()?;
    let folder = query.folder.as_deref().map(clean_path).transpose()?;
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let ids = author_ids(&state).await?;
    let emails = query.person.as_ref().map(|person| {
        ids.iter()
            .filter(|(_, id)| *id == person)
            .map(|(email, _)| email.clone())
            .collect::<Vec<_>>()
    });

    let filter = ops::LogFilter {
        path: path.clone(),
        folder: folder.clone(),
        emails,
        author: query.author.clone(),
    };
    // A filter is for the files and people of the default branch.
    let has_branches =
        path.is_none() && folder.is_none() && query.person.is_none() && query.author.is_none();
    // Later pages carry on from what the first one found.
    let (repo, head) = if query.offset == 0 {
        main_fetched(&state, &access.workspace).await?
    } else {
        main_now(&state, &access.workspace).await?
    };
    let (commits, names, asides, heads) = repo
        .read_history(move |r, changes| {
            let (commits, names) = ops::log(r, changes, head, &filter, LOG_DEPTH)?;
            if !has_branches {
                return Ok((commits, names, Vec::new(), Vec::new()));
            }
            let asides = ops::branch_logs(r, changes, head, LOG_DEPTH)?;
            Ok((commits, names, asides, ops::other_branches(r)?))
        })
        .await?;
    let saved = db::workspace_saved_versions(
        &state.db,
        access.workspace.id,
        path.is_some().then_some(names.as_slice()),
        folder.as_deref(),
        query.person.as_deref(),
        query.author.as_deref(),
    )
    .await?;

    // Each with the time it is sorted by. Commits stay in the branch's order: one
    // made by a computer whose clock is behind counts as made with the one before.
    let mut entries: Vec<(i64, LogEntry)> = Vec::new();
    let mut at = i64::MIN;
    for commit in commits.into_iter().rev() {
        at = at.max(commit.time);
        entries.push((at, commit_entry(commit, &ids)));
    }
    entries.reverse();
    // A branch's commits count as made after the one it starts from, and go before it.
    for aside in asides {
        let from = aside.last().and_then(|first| first.parent.clone());
        let mut at = entries
            .iter()
            .find(|(_, entry)| matches!(entry, LogEntry::Commit { id, .. } if Some(id) == from.as_ref()))
            .map_or(i64::MIN, |(at, _)| *at);
        let mut own: Vec<(i64, LogEntry)> = Vec::new();
        for commit in aside.into_iter().rev() {
            at = at.max(commit.time);
            let mut entry = commit_entry(commit, &ids);
            if let LogEntry::Commit { aside, .. } = &mut entry {
                *aside = true;
            }
            own.push((at, entry));
        }
        own.reverse();
        entries.splice(0..0, own);
    }
    for (_, entry) in &mut entries {
        if let LogEntry::Commit { id, branches, .. } = entry {
            let here = heads.iter().filter(|(_, head)| head.to_string() == *id);
            branches.extend(here.map(|(name, _)| name.clone()));
        }
    }
    entries.extend(saved.into_iter().map(|version| {
        let entry = saved_entry(version);
        (entry.time(), entry)
    }));
    // Stable, so commits made in the same second stay in the branch's order.
    entries.sort_by_key(|(at, _)| std::cmp::Reverse(*at));

    let words: Vec<String> = query
        .q
        .iter()
        .flat_map(|q| q.split_whitespace())
        .map(str::to_lowercase)
        .collect();
    entries.retain(|(_, entry)| entry.matches(&words));

    let total = entries.len();
    let mut entries: Vec<LogEntry> = entries
        .into_iter()
        .skip(query.offset)
        .take(limit)
        .map(|(_, entry)| entry)
        .collect();
    // Only for the page: it reads the content of every file they changed.
    let entries = repo
        .read_history(move |r, changes| {
            for entry in &mut entries {
                if let LogEntry::Commit { id, lines, .. } = entry {
                    *lines = changes.lines_of(r, git2::Oid::from_str(id)?)?;
                }
            }
            Ok(entries)
        })
        .await?;
    let end = query.offset + entries.len();
    Ok(Json(LogPage {
        entries,
        names,
        next: (end < total).then_some(end),
    }))
}

/// Everyone the workspace's history can be filtered by: once each, by name.
async fn log_people(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<Vec<LogAuthor>>, ApiError> {
    let ids = author_ids(&state).await?;
    let (repo, head) = main_now(&state, &access.workspace).await?;
    let authors = repo
        .read_history(move |r, _| ops::authors(r, head, LOG_DEPTH))
        .await?;
    let replacers = db::workspace_replacers(&state.db, access.workspace.id).await?;

    let committed = authors.into_iter().map(|(name, email)| LogAuthor {
        id: ids.get(&email.to_lowercase()).cloned(),
        name,
    });
    let replaced = replacers
        .into_iter()
        .map(|(id, name)| LogAuthor { id: Some(id), name });
    let mut seen = HashSet::new();
    let mut people: Vec<LogAuthor> = committed
        .chain(replaced)
        .filter(|person| seen.insert(person.id.clone().ok_or_else(|| person.name.clone())))
        .collect();
    people.sort_by_key(|person| person.name.to_lowercase());
    Ok(Json(people))
}

/// Every file the workspace's history can be filtered by, deleted ones included.
async fn log_paths(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<BTreeSet<String>>, ApiError> {
    let (repo, head) = main_now(&state, &access.workspace).await?;
    let mut paths = repo
        .read_history(move |r, changes| ops::paths(r, changes, head, LOG_DEPTH))
        .await?;
    paths.extend(db::workspace_saved_paths(&state.db, access.workspace.id).await?);
    Ok(Json(paths))
}

/// One entry of the workspace's history, by its commit's or saved version's id.
async fn log_entry(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, entry)): Path<(String, String)>,
) -> Result<Json<LogEntry>, ApiError> {
    if let Ok(version) = Uuid::try_parse(&entry) {
        let saved = db::workspace_saved_version(&state.db, access.workspace.id, version)
            .await?
            .ok_or(ApiError::NotFound)?;
        return Ok(Json(saved_entry(saved)));
    }
    let (repo, commit) = commit_now(&state, &access.workspace, &entry).await?;
    let (_, head) = main_now(&state, &access.workspace).await?;
    let (details, is_aside, names, counts) = repo
        .read_history(move |r, changes| {
            let is_aside = commit != head && !r.graph_descendant_of(head, commit)?;
            let heads = ops::other_branches(r)?.into_iter();
            let names = heads.filter(|(_, at)| *at == commit).map(|(name, _)| name);
            let counts = changes.lines_of(r, commit)?;
            let details = ops::commit_details(r, commit)?;
            Ok((details, is_aside, names.collect(), counts))
        })
        .await?;
    let mut entry = commit_entry(details, &author_ids(&state).await?);
    if let LogEntry::Commit {
        aside,
        branches,
        lines,
        ..
    } = &mut entry
    {
        *lines = counts;
        *aside = is_aside;
        *branches = names;
    }
    Ok(Json(entry))
}

/// A saved version's content, from any session the workspace has had.
async fn workspace_saved(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, version)): Path<(String, Uuid)>,
) -> Result<Response, ApiError> {
    let content = db::saved_version_content(&state.db, access.workspace.id, version)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response())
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
            let by = std::slice::from_ref(&access.user.id);
            for (path, _) in &files {
                db::record_file_edits(&state.db, session.id, path, by).await?;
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

/// The default branch, for browsing without a session.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct MainView {
    /// The commit these files are at; file contents are read from
    /// `history/{commit}/files/{path}`.
    commit: String,
    files: Vec<TreeEntry>,
}

/// The files on the default branch, after checking the remote for new commits.
async fn main_files(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<MainView>, ApiError> {
    let repo = repo(&state, &access.workspace).await?;
    let branch = access.workspace.default_branch.clone();
    fetch_to_browse(&access.workspace, &repo).await;
    let (commit, files) = repo
        .run(move |r| {
            let head = ops::branch_head(r, &branch)?;
            Ok((head, ops::list_files(r, head)?))
        })
        .await?;
    Ok(Json(MainView {
        commit: commit.to_string(),
        files,
    }))
}

async fn main_search(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<ops::SearchHit>>, ApiError> {
    let needle = query.q.trim().to_owned();
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    let (repo, commit) = main_now(&state, &access.workspace).await?;
    let hits = repo
        .run(move |r| ops::search(r, commit, &needle, 200))
        .await?;
    Ok(Json(hits))
}

async fn main_pdf(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = main_now(&state, &access.workspace).await?;
    pdf(&state, at, &query).await
}

async fn main_jump_to_source(
    State(state): State<AppState>,
    access: Access<Read>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = main_now(&state, &access.workspace).await?;
    source_place(&state, at, request).await
}

async fn main_jump_to_page(
    State(state): State<AppState>,
    access: Access<Read>,
    Json(request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = main_now(&state, &access.workspace).await?;
    page_place(&state, at, request).await
}

async fn main_prepare_jumps(
    State(state): State<AppState>,
    access: Access<Read>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = main_now(&state, &access.workspace).await?;
    prepare(&state, at, request).await
}

#[derive(Deserialize)]
struct CommitRequest {
    message: Option<String>,
    /// The changed files to commit; the rest stay uncommitted in the session.
    /// Everything, if left out.
    paths: Option<Vec<String>>,
}

async fn commit(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<CommitRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let ctx = ctx(&session, &repo);

    let mut message = request
        .message
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| session.title.clone());
    let author = author(&access.user);
    let branch = workspace.default_branch.clone();
    let (db, workspace_id, user_id) = (state.db.clone(), workspace.id, access.user.id.clone());

    let paths = match request.paths {
        Some(paths) if paths.is_empty() => return Err(bad("choose at least one file to commit")),
        Some(paths) => Some(
            paths
                .iter()
                .map(|p| clean_path(p))
                .collect::<Result<Vec<_>, _>>()?,
        ),
        None => None,
    };

    let outcome = state
        .collab
        .exclusive(&ctx, move || async move {
            let outcome: anyhow::Result<Option<(Squash, bool)>> = async {
                // Read after the flush: it records who edited, and a sync may have moved the base.
                let session = db::open_session(&db, workspace_id, session_id)
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("the session was closed"))?;
                let base = Oid::from_str(&session.base_commit)?;

                // Credit everyone who edited the files being committed, not
                // only whoever clicked commit.
                // A renamed file may be chosen by its old name; its editors
                // are kept under the new one. Only what is a rename right now
                // counts, as for what the commit takes.
                let renames = db::session_renames(&db, session.id).await?;
                let edited = match paths.clone() {
                    Some(paths) => {
                        let (refname, renames) = (session.branch.clone(), renames.clone());
                        let both = repo.run(move |r| {
                            let changed = ops::changed_files(r, base, ops::ref_head(r, &refname)?)?;
                            Ok(ops::with_needed(paths, &changed, &renames))
                        });
                        Some(both.await?)
                    }
                    None => None,
                };
                let co_authors: Vec<String> = db::editors_of(&db, session.id, edited.as_deref())
                    .await?
                    .into_iter()
                    .filter(|(id, _, _)| *id != user_id)
                    .map(|(id, name, email)| {
                        let author = Author::new(&name, &email_or_placeholder(&id, email));
                        format!("Co-authored-by: {author}")
                    })
                    .collect();
                message = ops::with_trailers(&message, &co_authors);

                let refname = session.branch.clone();
                let token = repo.token().await?;
                let mut settled = db::settled_conflicts(&db, session.id).await?;
                let outcome = repo
                    .run_remote(move |r| {
                        let (mut base, mut tip) = (base, ops::ref_head(r, &refname)?);
                        // Only the session's changed files can be chosen; a renamed
                        // one goes with both its old and new path.
                        let paths = match paths {
                            Some(paths) => {
                                let changed = ops::changed_files(r, base, tip)?;
                                let known = |p: &String| {
                                    changed.iter().any(|f| f.path == *p)
                                        || settled.iter().any(|f| f.path == *p)
                                };
                                if !paths.iter().all(known) {
                                    return Ok(None);
                                }
                                let paths = ops::with_needed(paths, &changed, &renames);
                                // Only the chosen files' settled conflicts are recorded.
                                settled.retain(|f| paths.contains(&f.path));
                                Some(paths)
                            }
                            None => None,
                        };
                        for file in &mut settled {
                            file.path_before =
                                ops::name_before(r, base, tip, &renames, &file.path)?;
                        }
                        // Set if the session's base moved without a commit being made.
                        let mut moved = None;
                        let mut attempt = 1;
                        loop {
                            // Start from what the remote has now.
                            ops::fetch(r, &branch, &token)?;
                            // Changes the default branch has made too stop being the
                            // session's, or it would undo a later revert of them.
                            let head = ops::branch_head(r, &branch)?;
                            if ops::has_settled_changes(r, base, tip, head)? {
                                (base, tip) = ops::follow(r, base, &refname, head)?;
                                moved = Some(base);
                            }
                            // What goes to the default branch: all of the session, or
                            // the chosen files.
                            let chosen = match &paths {
                                Some(paths) => {
                                    let changed = ops::changed_files(r, base, tip)?;
                                    let still: Vec<String> = paths
                                        .iter()
                                        .filter(|p| changed.iter().any(|f| f.path == **p))
                                        .cloned()
                                        .collect();
                                    ops::select(r, base, tip, &still)?.ok_or_else(|| {
                                        anyhow::anyhow!("a chosen file is unchanged")
                                    })?
                                }
                                None => tip,
                            };
                            let outcome = ops::squash(
                                r, &branch, base, chosen, &author, &message, &settled, &renames,
                            )?;
                            let Squash::Committed(commit) = outcome else {
                                return Ok(Some((outcome, None, moved, paths)));
                            };
                            match ops::push(r, &branch, commit, &token) {
                                Ok(()) => {
                                    // The session carries on from the new commit,
                                    // still holding what wasn't chosen.
                                    let (new_base, _) = ops::follow(r, chosen, &refname, commit)?;
                                    return Ok(Some((outcome, Some(new_base), None, paths)));
                                }
                                Err(e) if attempt == PUSH_ATTEMPTS => return Err(e),
                                Err(_) => attempt += 1,
                            }
                        }
                    })
                    .await?;
                let Some((outcome, committed, moved, paths)) = outcome else {
                    return Ok(None);
                };
                if let Some(new_base) = committed {
                    let base = new_base.to_string();
                    db::rebase_session(&db, session.id, &base).await?;
                    // What was committed is no longer this session's change.
                    db::forget_file_changes(&db, session.id, paths.as_deref()).await?;
                } else if let Some(new_base) = moved {
                    db::set_session_base(&db, session.id, &new_base.to_string()).await?;
                }
                Ok(Some((outcome, committed.is_some() || moved.is_some())))
            }
            .await;
            // Changes from outside the session may have come in, even if there
            // was nothing to commit.
            let reset = matches!(outcome, Ok(Some((_, true)))).then_some(Reset::Reconcile);
            (outcome.map(|done| done.map(|(outcome, _)| outcome)), reset)
        })
        .await??;
    let Some(outcome) = outcome else {
        return Err(bad(
            "only files the session has changed or settled can be committed",
        ));
    };

    match outcome {
        Squash::Committed(commit) => {
            // Other open sessions pick the commit up like any outside push.
            sync::workspace_soon(
                &state,
                db::WorkspaceRepo {
                    id: workspace.id,
                    repo: workspace.repo.clone(),
                    default_branch: workspace.default_branch.clone(),
                },
            );
            Ok(Json(json!({ "commit": commit.to_string() })))
        }
        Squash::NothingToCommit => Ok(Json(json!({ "commit": null }))),
        Squash::Conflicts(paths) => Err(ApiError::Conflict(json!({
            "error": "these files were also changed outside this session",
            "conflicts": paths,
        }))),
    }
}

#[derive(Deserialize)]
struct DraftRequest {
    /// The changed files that would be committed.
    paths: Vec<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct DraftedDescription {
    /// `null` if there is no draft: the workspace has them off, or the model
    /// didn't answer in time.
    text: Option<String>,
}

/// Drafts the description of a commit of the chosen files. Commits nothing.
async fn draft_description(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<DraftRequest>,
) -> Result<Json<DraftedDescription>, ApiError> {
    let none = Json(DraftedDescription { text: None });
    let (live, repo, _) = session(&state, &access.workspace, session_id).await?;
    let Some(drafter) = state
        .drafter
        .as_ref()
        .filter(|_| access.workspace.draft_descriptions)
    else {
        return Ok(none);
    };

    state.collab.flush(&ctx(&live, &repo)).await?;
    // Read after the flush: a sync may have moved the base.
    let (live, repo, recorded) = session(&state, &access.workspace, session_id).await?;
    let renames = db::session_renames(&state.db, live.id).await?;
    let settled = db::settled_conflicts(&state.db, live.id).await?;
    let changes = repo
        .run(move |r| {
            let tip = ops::ref_head(r, &live.branch)?;
            let base = ops::session_base(r, recorded, tip)?;
            let changed = ops::changed_files(r, base, tip)?;
            let paths = ops::with_both_sides(request.paths, &changed, &renames);
            // Settled by taking the default branch's version, so there is no change to show.
            let taken: Vec<String> = settled
                .into_iter()
                .map(|f| f.path)
                .filter(|p| paths.contains(p) && !changed.iter().any(|f| f.path == *p))
                .collect();
            let mut chosen = ops::with_renames(changed, &renames);
            chosen.retain(|f| paths.contains(&f.path));
            let mut text = ops::describe_changes(r, base, tip, &chosen, MAX_DRAFT_BYTES)?;
            for path in taken {
                text.push_str(&format!(
                    "Settled a conflict in {path} by keeping the default branch's version\n"
                ));
            }
            Ok(text)
        })
        .await?;
    // Asked again right before sending: an admin may have turned drafts off meanwhile.
    if changes.is_empty() || !db::draft_descriptions(&state.db, access.workspace.id).await? {
        return Ok(none);
    }
    Ok(Json(DraftedDescription {
        text: drafter.describe(&changes).await,
    }))
}

/// Either `keep` (one whole side) or `text` with `theirs_version` (the two
/// put together, against the version of the default branch's copy that the
/// conflict was shown with).
#[derive(Deserialize)]
struct Resolve {
    path: String,
    keep: Option<KeepSide>,
    text: Option<String>,
    /// The default branch's version the choice was made on (`theirs_version`
    /// of the conflict, `null` when the file is deleted there). Required with
    /// `text`; with `keep` it is checked if the field is sent at all.
    #[serde(default, deserialize_with = "sent")]
    theirs_version: Option<Option<String>>,
    /// The session's version the choice was made on (`mine_version` of the
    /// conflict). Required with `text`; with `keep` it is checked if sent.
    mine_version: Option<String>,
}

/// Tells a field sent as `null` from one left out.
fn sent<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(de).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum KeepSide {
    Mine,
    Theirs,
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
    let (db, workspace_id, branch) = (
        state.db.clone(),
        workspace.id,
        workspace.default_branch.clone(),
    );
    let mine_version = request.mine_version;
    let theirs_seen = request.theirs_version.clone();
    let keep = match (request.keep, request.text, request.theirs_version) {
        (Some(KeepSide::Mine), None, _) => ops::Keep::Mine,
        (Some(KeepSide::Theirs), None, _) => ops::Keep::Theirs,
        (None, Some(text), Some(Some(theirs_version))) if mine_version.is_some() => {
            ops::Keep::Merged {
                text,
                theirs_version,
            }
        }
        _ => {
            return Err(bad(
                "send either `keep`, or `text` with `theirs_version` and `mine_version`",
            ));
        }
    };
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
                let session = db::open_session(&db, workspace_id, session_id)
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("the session was closed"))?;
                let base = Oid::from_str(&session.base_commit)?;
                let (refname, file) = (session.branch.clone(), path.clone());
                let renames = db::session_renames(&db, session_id).await?;
                let (resolved, before, after, started_from, folder) = repo
                    .run(move |r| {
                        let tip = ops::ref_head(r, &refname)?;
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
                            return Ok((Resolved::Stale, None, None, None, folder));
                        }
                        let name_before = ops::name_before(r, base, tip, &renames, &file)?;
                        let started_from = ops::started_from(r, base, &name_before)?;
                        let before = ops::read_file(r, tip, &file)?;
                        let seen = ops::Seen {
                            mine: mine_version.as_deref(),
                            theirs: theirs_seen.as_ref().map(|seen| seen.as_deref()),
                        };
                        let resolved = ops::resolve(
                            r,
                            &branch,
                            base,
                            &refname,
                            &file,
                            &name_before,
                            keep,
                            seen,
                        )?;
                        let after = ops::read_file(r, ops::ref_head(r, &refname)?, &file)?;
                        Ok((resolved, before, after, started_from, folder))
                    })
                    .await?;
                let mut kept = None;
                if let Resolved::Done(new_base) = resolved {
                    db::set_session_base(&db, session_id, &new_base.to_string()).await?;
                    // The commit that takes this file records the session's side.
                    db::record_settled_conflict(
                        &db,
                        session_id,
                        &path,
                        before.as_deref(),
                        started_from.as_deref(),
                        &user_id,
                    )
                    .await?;
                    if wrote {
                        let by = std::slice::from_ref(&user_id);
                        db::record_file_edits(&db, session_id, &path, by).await?;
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
            "a deleted file or one that isn't text can only be settled by keeping one side",
        )),
    }
}

async fn repo(state: &AppState, workspace: &Workspace) -> Result<RepoHandle, ApiError> {
    Ok(state.repos.get(workspace.id, &workspace.repo).await?)
}

/// An open session of this workspace, its repository, and its base commit.
async fn session(
    state: &AppState,
    workspace: &Workspace,
    id: Uuid,
) -> Result<(EditSession, RepoHandle, Oid), ApiError> {
    let session = db::open_session(&state.db, workspace.id, id)
        .await?
        .ok_or(ApiError::NotFound)?;
    let base = Oid::from_str(&session.base_commit).map_err(anyhow::Error::from)?;
    Ok((session, repo(state, workspace).await?, base))
}

fn ctx(session: &EditSession, repo: &RepoHandle) -> SessionCtx {
    SessionCtx {
        id: session.id,
        repo: repo.clone(),
        refname: session.branch.clone(),
    }
}

fn author(user: &User) -> Author {
    Author::new(
        &user.name,
        &email_or_placeholder(&user.id, user.email.clone()),
    )
}

fn email_or_placeholder(user_id: &str, email: Option<String>) -> String {
    email.unwrap_or_else(|| format!("{user_id}@users.noreply.id.berkeley.mt"))
}

fn bad(message: &str) -> ApiError {
    ApiError::BadRequest(message.to_owned())
}

/// The `name` of an `owner/name` on GitHub, or `None` if it isn't one.
fn repo_name(repo: &str) -> Option<&str> {
    let part = |p: &str| {
        !p.is_empty()
            && p != "."
            && p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    let (owner, name) = repo.split_once('/')?;
    (part(owner) && part(name)).then_some(name)
}

/// A path inside the repository: relative, no `.`/`..` parts, and not git's own files.
fn clean_path(path: &str) -> Result<String, ApiError> {
    let ok = !path.is_empty()
        && path.len() <= 1024
        && !path.contains(['\\', '\0'])
        && path.split('/').all(|part| {
            !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
        });
    if ok {
        Ok(path.to_owned())
    } else {
        Err(bad("that isn't a valid file path"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_repository() {
        for good in ["main.typ", "a/b/c.typ", "notes (old)/x y.typ", ".gitignore"] {
            assert!(clean_path(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "/etc/passwd",
            "a/../b",
            "./a",
            "a//b",
            "a/",
            ".git/config",
            "a/.GIT/x",
            "a\\b",
        ] {
            assert!(clean_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn names_of_repos() {
        assert_eq!(repo_name("berkeleymt/bmt-docs"), Some("bmt-docs"));
        for bad in ["berkeleymt", "berkeleymt/", "berkeleymt/../x", "a/b/c"] {
            assert_eq!(repo_name(bad), None, "{bad}");
        }
    }
}
