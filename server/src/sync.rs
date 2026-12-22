//! Keeps open sessions up to date with pushes made outside the editor.

use anyhow::Result;
use git2::Oid;
use uuid::Uuid;

use crate::{
    AppState,
    collab::{Reset, SessionCtx},
    db::{self, WorkspaceRepo},
    git::{RepoHandle, ops},
};

/// Fetches the workspace's repository and brings each open session up to date.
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
    for session in db::open_sessions(&state.db, workspace.id).await? {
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
    let Some(session) = db::open_session(&state.db, workspace.id, session_id).await? else {
        return Ok(());
    };
    // Checked first without disturbing the session: this is the usual case.
    let base = Oid::from_str(&session.base_commit)?;
    if repo.run(move |r| up_to_date(r, base, head)).await? {
        return Ok(());
    }

    let ctx = SessionCtx {
        id: session.id,
        repo: repo.clone(),
        refname: session.branch.clone(),
    };
    let (db, repo) = (state.db.clone(), repo.clone());
    let (workspace_id, branch) = (workspace.id, workspace.default_branch.clone());
    let followed = state
        .collab
        .exclusive(&ctx, move || async move {
            let followed: Result<bool> = async {
                // Read again: a commit may have moved the session and the branch meanwhile.
                let Some(session) = db::open_session(&db, workspace_id, session_id).await? else {
                    return Ok(false);
                };
                let base = Oid::from_str(&session.base_commit)?;
                let new_base = repo
                    .run(move |r| {
                        let head = ops::branch_head(r, &branch)?;
                        if up_to_date(r, base, head)? {
                            return Ok(None);
                        }
                        ops::follow(r, base, &session.branch, head).map(|(base, _)| Some(base))
                    })
                    .await?;
                let Some(new_base) = new_base else {
                    return Ok(false);
                };
                db::set_session_base(&db, session_id, &new_base.to_string()).await?;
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

/// Whether a session based on `base` is on `head`. Being on a later commit
/// doesn't count: the default branch was put back to `head` since.
fn up_to_date(repo: &git2::Repository, base: Oid, head: Oid) -> Result<bool> {
    Ok(ops::branch_commit(repo, base)? == head)
}
