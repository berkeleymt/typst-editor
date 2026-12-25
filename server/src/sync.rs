//! Keeps sessions up to date with pushes made outside the editor.

use anyhow::Result;
use git2::Oid;
use uuid::Uuid;

use crate::{
    AppState,
    collab::SessionCtx,
    db::{self, WorkspaceRepo},
    git::{RepoHandle, ops},
    open_commit::{self, Replaced},
};

/// Fetches the workspace's repository and brings each session up to date.
pub async fn workspace(state: &AppState, workspace: &WorkspaceRepo) -> Result<()> {
    let repo = state.repos.get(workspace.id, &workspace.repo).await?;
    let branch = workspace.default_branch.clone();
    let token = repo.token().await?;
    let head = repo
        .run_remote(move |r| {
            ops::fetch(r, &branch, &token)?;
            ops::branch_head(r, &branch)
        })
        .await?;
    for session in db::sessions(&state.db, workspace.id).await? {
        if let Err(e) = follow(state, &repo, workspace, session.id, head).await {
            tracing::error!(session = %session.id, "following the default branch: {e:#}");
        }
    }
    // Only the history shows these, so they come last.
    let branch = workspace.default_branch.clone();
    let token = repo.token().await?;
    repo.run_remote(move |r| ops::fetch_others(r, &branch, &token))
        .await
}

/// Like `workspace`, for the workspace with this id, in the background.
pub fn workspace_soon(state: &AppState, workspace: WorkspaceRepo) {
    let state = state.clone();
    tokio::spawn(async move {
        if let Err(e) = self::workspace(&state, &workspace).await {
            tracing::error!(repo = %workspace.repo, "syncing: {e:#}");
        }
    });
}

async fn follow(
    state: &AppState,
    repo: &RepoHandle,
    workspace: &WorkspaceRepo,
    session_id: Uuid,
    head: Oid,
) -> Result<()> {
    let Some(session) = db::session(&state.db, workspace.id, session_id).await? else {
        return Ok(());
    };
    // Also if it is on a later commit: the default branch was put back since.
    // Checked first without disturbing the session: this is the usual case.
    let open = session.open_commit.0;
    if repo
        .run(move |r| Ok(ops::Open::read(r, open)?.main == head))
        .await?
    {
        return Ok(());
    }

    // Not while a commit is on its way.
    let _following = repo.following.lock().await;
    if catch_up(state, repo, &workspace.default_branch, session_id).await? {
        tracing::info!(session = %session_id, %head, "session followed the default branch");
    }
    Ok(())
}

/// Moves the session onto the default branch as last fetched, or pushed. Answers
/// with whether that changed it. For whoever holds `RepoHandle::following`.
pub async fn catch_up(
    state: &AppState,
    repo: &RepoHandle,
    branch: &str,
    session_id: Uuid,
) -> Result<bool> {
    let ctx = SessionCtx {
        id: session_id,
        repo: repo.clone(),
    };
    let (db, repo, branch) = (state.db.clone(), repo.clone(), branch.to_owned());
    state
        .collab
        .exclusive(&ctx, move || async move {
            let followed: Result<Option<Replaced>> = async {
                let open = db::open_commit(&db, session_id).await?;
                let documents = db::documents(&db, session_id).await?;
                let (open, moved, renamed) = repo
                    .run(move |r| {
                        let open = ops::Open::read(r, open)?;
                        let head = ops::branch_head(r, &branch)?;
                        let documents = documents.into_iter().map(|(_, path)| path).collect();
                        let (moved, renamed, _) = open.follow(r, session_id, head, &documents)?;
                        Ok((open, moved, renamed))
                    })
                    .await?;
                if open == moved {
                    return Ok(None);
                }
                let replaced =
                    open_commit::replace(&db, &repo, session_id, open, moved, renamed, None)
                        .await?;
                let main = replaced.open.main;
                let forgot = repo.run(move |r| ops::forget_sent(r, session_id, main));
                if let Err(e) = forgot.await {
                    tracing::warn!(session = %session_id, "forgetting sent commits: {e:#}");
                }
                Ok(Some(replaced))
            }
            .await;
            match followed {
                Ok(replaced) => (Ok(replaced.is_some()), replaced),
                Err(e) => (Err(e), None),
            }
        })
        .await?
}
