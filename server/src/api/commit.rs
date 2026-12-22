//! Committing a session to the default branch.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use git2::Oid;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, ctx, email_or_placeholder, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    collab::Reset,
    db,
    git::ops::{self, Author, Squash},
    sync,
};

/// How often a commit is retried when someone else pushes at the same moment.
const PUSH_ATTEMPTS: usize = 3;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/w/{workspace}/sessions/{session}/commit", post(commit))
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
