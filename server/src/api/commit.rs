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

use super::{
    ApiError, author, bad, clean_paths, email_or_placeholder, exclusive, in_repo, session, written,
};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Author, Open, RemoteError, Uncommitted},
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

    let message = written(request.message).unwrap_or(session.title);
    if request.paths.as_ref().is_some_and(Vec::is_empty) {
        return Err(bad("choose at least one file to commit"));
    }
    let paths = request.paths.as_deref().map(clean_paths).transpose()?;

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

    let commit = outcome.map_err(|paths| {
        ApiError::Conflict(json!({
            "error": "these files were also changed outside this session",
            "conflicts": paths,
        }))
    })?;
    if commit.is_some() {
        // Other sessions pick the commit up like any outside push.
        sync::workspace_soon(
            &state,
            db::WorkspaceRepo {
                id: workspace.id,
                repo: workspace.repo.clone(),
                default_branch: workspace.default_branch.clone(),
            },
        );
    }
    Ok(Json(json!({ "commit": commit.map(|id| id.to_string()) })))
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
    // What is there as this is asked for, also if another commit is on its way.
    let there = exclusive(state, repo, session_id, move |db, repo, open| async move {
        let files = match paths {
            Some(paths) => Some(in_repo(&repo, move |r| chosen(r, open, paths)).await?),
            None => None,
        };
        let ids = files
            .as_ref()
            .map(|ids| Vec::from_iter(ids.iter().copied()));
        let editors = db::authors_of(&db, session_id, ids.as_deref()).await?;
        Ok(((open, files, editors), None))
    });
    let (open, files, editors) = there.await?;

    // Credit everyone who edited the files being committed, not only whoever
    // clicked commit.
    let co_authors: Vec<String> = editors
        .into_iter()
        .filter(|(id, _, _)| *id != user.id)
        .map(|(id, name, email)| {
            let author = Author::new(&name, &email_or_placeholder(&id, email));
            format!("Co-authored-by: {author}")
        })
        .collect();
    let message = ops::with_trailers(&message, &co_authors);

    let _following = repo.following.lock().await;
    let (author, token) = (author(user), repo.token().await?);
    let to = branch.to_owned();
    let outcome = repo
        .run_remote(move |r| send(r, session_id, open, files, &author, &message, &to, &token))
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

/// The files to commit when those at `paths` were chosen. Only the session's
/// changed files can be.
fn chosen(r: &Repository, open: Open, paths: Vec<String>) -> Result<BTreeSet<Uuid>, ApiError> {
    let files = Uncommitted::read(r, open)?;
    let changed = files.changed();
    let ids = paths.iter().map(|path| files.ids.find(path));
    let ids: Option<BTreeSet<Uuid>> = ids.collect();
    match ids.filter(|ids| ids.is_subset(&changed)) {
        Some(ids) => Ok(files.with_needed(ids)),
        None => Err(bad(
            "these files changed while you were committing. Check the list and commit again.",
        )),
    }
}

/// Makes a commit of the `chosen` changed files of `open`, or all, and pushes it.
/// Again if the push fails and the commit isn't on the branch then.
#[allow(clippy::too_many_arguments)]
fn send(
    r: &Repository,
    session: Uuid,
    open: Open,
    chosen: Option<BTreeSet<Uuid>>,
    author: &Author,
    message: &str,
    branch: &str,
    token: &ops::Token,
) -> anyhow::Result<Outcome> {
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
        let (now, landed) = open.follow(r, session, head)?;
        if landed.is_some_and(|commit| sent.contains(&commit)) {
            return Ok(Ok(landed));
        }
        if let Some(e) = failed
            && sent.len() == PUSH_ATTEMPTS
        {
            return Err(e);
        }
        let split = match ops::Split::new(r, now, chosen.as_ref())? {
            Ok(split) => split,
            Err(in_the_way) => return Ok(Err(in_the_way)),
        };
        let Some(commit) = split.commit(r, session, author, message)? else {
            // An earlier commit that nobody heard back about may have it all.
            return Ok(Ok(landed));
        };
        ops::keep_sent(r, session, open, chosen.as_ref(), now, commit)?;
        match ops::push(r, branch, commit, token) {
            Ok(()) => return Ok(Ok(Some(commit))),
            Err(e) => {
                if is_refused(&e) {
                    ops::drop_sent(r, session, commit)?;
                }
                failed = Some(e);
            }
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
