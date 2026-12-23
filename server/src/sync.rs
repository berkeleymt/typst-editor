//! Keeps sessions up to date with pushes made outside the editor.

use anyhow::Result;
use git2::Oid;
use uuid::Uuid;

use crate::{
    AppState,
    collab::{Reset, SessionCtx},
    db::{self, WorkspaceRepo},
    git::{RepoHandle, ops},
    open_commit,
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

    let ctx = SessionCtx {
        id: session.id,
        repo: repo.clone(),
    };
    let (db, repo) = (state.db.clone(), repo.clone());
    let branch = workspace.default_branch.clone();
    let followed = state
        .collab
        .exclusive(&ctx, move || async move {
            let followed: Result<bool> = async {
                // Read again: a commit may have moved the session and the branch meanwhile.
                let open = db::open_commit(&db, session_id).await?;
                let (open, moved) = repo
                    .run(move |r| {
                        let open = ops::Open::read(r, open)?;
                        let head = ops::branch_head(r, &branch)?;
                        if open.main == head {
                            return Ok((open, open));
                        }
                        Ok((open, ops::follow(r, open, head)?))
                    })
                    .await?;
                if open == moved {
                    return Ok(false);
                }
                open_commit::replace(&db, &repo, session_id, open, moved).await?;
                Ok(true)
            }
            .await;
            let reset = matches!(followed, Ok(true)).then_some(Reset::Reconcile);
            (followed, reset)
        })
        .await??;
    if followed {
        tracing::info!(session = %session_id, %head, "session followed the default branch");
    }
    Ok(())
}
