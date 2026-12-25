//! Committing a session to the default branch.

use std::collections::BTreeSet;

use anyhow::Context;
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use git2::{Oid, Repository};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, author, bad, clean_path, email_or_placeholder, open_now, session};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    collab::SessionCtx,
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Author, Open, RemoteError},
    },
    sync,
};

/// How often a commit is retried when someone else pushes at the same moment.
const PUSH_ATTEMPTS: usize = 3;
const NO_ANSWER: &str =
    "the repository stopped answering, so it isn't known yet whether the commit went in";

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

/// The commit that was made; `None` if there was nothing to commit. The paths
/// of conflicts that were in the way, if there were any.
type Outcome = Result<Option<Oid>, Vec<String>>;

async fn commit(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<CommitRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let (session, repo, _) = session(&state, workspace, session_id).await?;

    let message = request
        .message
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| session.title.clone());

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

    // It goes on if the browser that asked goes away.
    let (state_, branch) = (state.clone(), workspace.default_branch.clone());
    let made = tokio::spawn(async move {
        make(
            &state_,
            &repo,
            session_id,
            &branch,
            &access.user,
            message,
            paths,
        )
        .await
    });
    let outcome = made.await.context("committing")??;

    match outcome {
        Ok(Some(commit)) => {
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
        Ok(None) => Ok(Json(json!({ "commit": null }))),
        Err(paths) => Err(ApiError::Conflict(json!({
            "error": "these files were also changed outside this session",
            "conflicts": paths,
        }))),
    }
}

/// Commits what the session has now, holding nobody up: people go on editing
/// while the remote is asked. The session then follows the default branch, as
/// after any push, and finds the commit there.
async fn make(
    state: &AppState,
    repo: &RepoHandle,
    session_id: Uuid,
    branch: &str,
    user: &User,
    message: String,
    paths: Option<Vec<String>>,
) -> Result<Outcome, ApiError> {
    let db = &state.db;
    let _following = repo.following.lock().await;
    let ctx = SessionCtx {
        id: session_id,
        repo: repo.clone(),
    };
    state.collab.flush(&ctx).await?;
    let open = open_now(db, repo, session_id).await?;

    // Only the session's changed files can be chosen; a renamed one goes with
    // both its old and new path.
    let paths = match paths {
        Some(paths) => {
            let chosen = repo.run(move |r| {
                let changed = ops::changed_files(r, open.base, open.id)?;
                let known = |p: &String| changed.iter().any(|f| f.path == *p);
                if !paths.iter().all(known) {
                    return Ok(None);
                }
                let renames = ops::renames(r, open.base, open.id)?;
                Ok(Some(ops::with_needed(paths, &changed, &renames)))
            });
            let Some(chosen) = chosen.await? else {
                return Err(bad(
                    "these files changed while you were committing. Check the list and commit again.",
                ));
            };
            Some(chosen)
        }
        None => None,
    };

    // Credit everyone who edited the files being committed, not only whoever
    // clicked commit.
    let co_authors: Vec<String> = db::authors_of(db, session_id, paths.as_deref())
        .await?
        .into_iter()
        .filter(|(id, _, _)| *id != user.id)
        .map(|(id, name, email)| {
            let author = Author::new(&name, &email_or_placeholder(&id, email));
            format!("Co-authored-by: {author}")
        })
        .collect();
    let message = ops::with_trailers(&message, &co_authors);

    let (author, token) = (author(user), repo.token().await?);
    let to = branch.to_owned();
    let outcome = repo
        .run_remote(move |r| send(r, session_id, open, paths, &author, &message, &to, &token))
        .await?;
    let is_made = matches!(outcome, Ok(Some(_)));
    if let Err(e) = sync::catch_up(state, repo, branch, session_id).await {
        // The commit is made, so this must not make it look failed.
        if !is_made {
            return Err(e.into());
        }
        tracing::error!(session = %session_id, "following a commit: {e:#}");
    }
    if is_made && let Err(e) = db::record_edit(db, session_id).await {
        tracing::warn!(session = %session_id, "noting a commit: {e:#}");
    }
    Ok(outcome)
}

/// Makes a commit of the changed files `paths` of `open`, or all, and pushes it.
/// Again if the push fails and the commit isn't on the branch then.
#[allow(clippy::too_many_arguments)]
fn send(
    r: &Repository,
    session: Uuid,
    open: Open,
    paths: Option<Vec<String>>,
    author: &Author,
    message: &str,
    branch: &str,
    token: &ops::Token,
) -> anyhow::Result<Outcome> {
    let chosen: BTreeSet<String> = paths.iter().flatten().cloned().collect();
    let mut sent = Vec::new();
    let mut failed = None;
    loop {
        // Start from what the remote has now.
        let head = match ops::fetch(r, branch, token) {
            Ok(head) => head,
            Err(e) => {
                return Err(match failed {
                    None => e,
                    Some(refused) if is_refused(&refused) => refused,
                    Some(_) => RemoteError::Unreachable(NO_ANSWER).into(),
                });
            }
        };
        let (now, renamed, landed) = open.follow(r, session, head, &chosen)?;
        if landed.is_some_and(|commit| sent.contains(&commit)) {
            return Ok(Ok(landed));
        }
        if let Some(e) = failed
            && sent.len() == PUSH_ATTEMPTS
        {
            return Err(e);
        }
        // What was chosen by the names from before the push.
        let name_now =
            |path: &String| ops::name_after(&renamed, path).unwrap_or_else(|| path.clone());
        let paths_now: Option<Vec<String>> = paths
            .as_ref()
            .map(|paths| paths.iter().map(name_now).collect());
        let split = match ops::Split::new(r, now, paths_now.as_deref())? {
            Ok(split) => split,
            Err(in_the_way) => return Ok(Err(in_the_way)),
        };
        let Some(commit) = split.commit(r, session, author, message)? else {
            // An earlier commit that nobody heard back about may have it all.
            return Ok(Ok(landed));
        };
        ops::keep_sent(r, session, open, paths.as_deref(), commit)?;
        match ops::push(r, branch, commit, token) {
            Ok(()) => return Ok(Ok(Some(commit))),
            Err(e) => failed = Some(e),
        }
        sent.push(commit);
    }
}

fn is_refused(e: &anyhow::Error) -> bool {
    matches!(
        e.downcast_ref(),
        Some(RemoteError::Refused(_) | RemoteError::NoBranch(_))
    )
}
