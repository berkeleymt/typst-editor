//! Committing a session to the default branch.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, ctx, email_or_placeholder, open_now, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    collab::Reset,
    db,
    git::ops::{self, Author, Squash},
    open_commit, sync,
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
    let (db, user_id) = (state.db.clone(), access.user.id.clone());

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
                let open = open_now(&db, &repo, session_id).await?;

                // Credit everyone who edited the files being committed, not
                // only whoever clicked commit.
                // A renamed file may be chosen by its old name; its editors
                // are kept under the new one. Only what is a rename right now
                // counts, as for what the commit takes.
                let renames = db::session_renames(&db, session_id).await?;
                let edited = match paths.clone() {
                    Some(paths) => {
                        let renames = renames.clone();
                        let both = repo.run(move |r| {
                            let changed = ops::changed_files(r, open.base, open.id)?;
                            Ok(ops::with_needed(paths, &changed, &renames))
                        });
                        Some(both.await?)
                    }
                    None => None,
                };
                let co_authors: Vec<String> = db::editors_of(&db, session_id, edited.as_deref())
                    .await?
                    .into_iter()
                    .filter(|(id, _, _)| *id != user_id)
                    .map(|(id, name, email)| {
                        let author = Author::new(&name, &email_or_placeholder(&id, email));
                        format!("Co-authored-by: {author}")
                    })
                    .collect();
                message = ops::with_trailers(&message, &co_authors);

                let token = repo.token().await?;
                let mut settled = db::settled_conflicts(&db, session_id).await?;
                let before = open;
                let outcome = repo
                    .run_remote(move |r| {
                        let mut open = before;
                        // Only the session's changed files can be chosen; a renamed
                        // one goes with both its old and new path.
                        let paths = match paths {
                            Some(paths) => {
                                let changed = ops::changed_files(r, open.base, open.id)?;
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
                                ops::name_before(r, open.base, open.id, &renames, &file.path)?;
                        }
                        let mut attempt = 1;
                        loop {
                            // Start from what the remote has now.
                            ops::fetch(r, &branch, &token)?;
                            // Changes the default branch has made too stop being the
                            // session's, or it would undo a later revert of them.
                            let head = ops::branch_head(r, &branch)?;
                            if ops::has_settled_changes(r, open.base, open.id, head)? {
                                open = ops::follow(r, open, head)?;
                            }
                            let ops::Open { base, id: tip, .. } = open;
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
                                return Ok(Some((outcome, open, paths)));
                            };
                            match ops::push(r, &branch, commit, &token) {
                                Ok(()) => {
                                    // The session carries on from the new commit,
                                    // still holding what wasn't chosen.
                                    let open = ops::after_commit(r, open, chosen, commit)?;
                                    return Ok(Some((outcome, open, paths)));
                                }
                                Err(e) if attempt == PUSH_ATTEMPTS => return Err(e),
                                Err(_) => attempt += 1,
                            }
                        }
                    })
                    .await?;
                let Some((outcome, after, paths)) = outcome else {
                    return Ok(None);
                };
                open_commit::replace(&db, &repo, session_id, before, after).await?;
                if matches!(outcome, Squash::Committed(_)) {
                    db::record_edit(&db, session_id).await?;
                    // What was committed is no longer this session's change.
                    db::forget_file_changes(&db, session_id, paths.as_deref()).await?;
                }
                Ok(Some((outcome, before != after)))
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
            "these files changed while you were committing. Check the list and commit again.",
        ));
    };

    match outcome {
        Squash::Committed(commit) => {
            // Other sessions pick the commit up like any outside push.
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
