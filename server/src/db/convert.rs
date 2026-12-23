//! Gives the sessions from before migration 12 their open commits.

use anyhow::{Context, Result};
use git2::{Oid, Repository};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::git::{Repos, ops};

/// The last migration before sessions had an open commit.
pub const BEFORE: i64 = 11;

#[derive(sqlx::FromRow)]
struct Session {
    id: Uuid,
    workspace_id: Uuid,
    branch: String,
    base_commit: String,
}

/// Makes the commits and lists them in the temporary table `converted_sessions`,
/// which migration 12 reads on the same connection. The sessions themselves
/// stay as they are, so if one can't be converted, nothing has changed.
pub async fn make_open_commits(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let is_done: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version > $1 AND success)",
    )
    .bind(BEFORE)
    .fetch_one(&mut *conn)
    .await?;
    if is_done {
        return Ok(());
    }
    sqlx::query(
        "CREATE TEMPORARY TABLE converted_sessions (
             session_id   uuid PRIMARY KEY,
             workspace_id uuid NOT NULL,
             open_commit  text NOT NULL
         )",
    )
    .execute(&mut *conn)
    .await?;

    let sessions: Vec<Session> = sqlx::query_as(
        "SELECT id, workspace_id, branch, base_commit FROM edit_sessions WHERE status = 'open'",
    )
    .fetch_all(&mut *conn)
    .await?;
    for session in sessions {
        let (id, workspace) = (session.id, session.workspace_id);
        make(conn, repos, id, workspace, move |r| {
            ops::from_autosaves(r, &session.branch, Oid::from_str(&session.base_commit)?)
        })
        .await
        .with_context(|| format!("session {id} of workspace {workspace} has no open commit"))?;
    }

    let only_closed: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT w.id, w.repo, w.default_branch FROM workspaces w
         WHERE NOT EXISTS (
                 SELECT 1 FROM edit_sessions s WHERE s.workspace_id = w.id AND s.status = 'open')
           AND EXISTS (
                 SELECT 1 FROM edit_sessions s JOIN saved_versions v ON v.session_id = s.id
                 WHERE s.workspace_id = w.id)",
    )
    .fetch_all(&mut *conn)
    .await?;
    for (workspace, repo, branch) in only_closed {
        let made = async {
            fetch_if_gone(repos, workspace, &repo, &branch).await?;
            make(conn, repos, Uuid::new_v4(), workspace, move |r| {
                ops::Open::new(r, ops::branch_head(r, &branch)?)
            })
            .await
        };
        made.await.with_context(|| {
            format!("workspace {workspace} has no session for its saved versions")
        })?;
    }
    Ok(())
}

/// Gets the default branch from the remote if the clone was lost: with nothing
/// uncommitted, all of it is there.
async fn fetch_if_gone(repos: &Repos, workspace: Uuid, repo: &str, branch: &str) -> Result<()> {
    let repo = repos.get(workspace, repo).await?;
    let name = branch.to_owned();
    if repo
        .run(move |r| Ok(ops::branch_head(r, &name).is_ok()))
        .await?
    {
        return Ok(());
    }
    let (name, token) = (branch.to_owned(), repo.token().await?);
    repo.run_remote(move |r| ops::fetch(r, &name, &token)).await
}

async fn make(
    conn: &mut PgConnection,
    repos: &Repos,
    session: Uuid,
    workspace: Uuid,
    open: impl FnOnce(&Repository) -> Result<ops::Open> + Send + 'static,
) -> Result<()> {
    let path = repos.path(workspace);
    let made = tokio::task::spawn_blocking(move || {
        let repo = Repository::open_bare(path)?;
        let open = open(&repo)?;
        ops::keep_open(&repo, session, open.id)?;
        anyhow::Ok(open.id)
    });
    sqlx::query("INSERT INTO converted_sessions VALUES ($1, $2, $3)")
        .bind(session)
        .bind(workspace)
        .bind(made.await??.to_string())
        .execute(conn)
        .await?;
    Ok(())
}
