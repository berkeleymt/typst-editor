//! Workspaces, their roles, and collaboration sessions.

use std::time::Duration;

use anyhow::{Result, ensure};
use git2::Oid;
use serde::Serialize;
use sqlx::{PgExecutor, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use super::User;
use crate::auth::perms::Role;

const LOCK_RETRY: Duration = Duration::from_millis(50);

#[derive(Debug, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct WorkspaceSummary {
    pub name: String,
    pub repo: String,
}

/// The workspaces the person holds any role in.
pub async fn workspaces_for(db: &PgPool, user: &User) -> Result<Vec<WorkspaceSummary>> {
    Ok(sqlx::query_as(
        "SELECT w.name, w.repo FROM workspaces w
         WHERE EXISTS (
             SELECT 1 FROM workspace_roles r
             WHERE r.workspace_id = w.id
               AND ((r.subject_type = 'user' AND r.subject = $1)
                 OR (r.subject_type = 'group' AND r.subject = ANY($2))))
         ORDER BY lower(w.name)",
    )
    .bind(&user.id)
    .bind(&user.groups.0)
    .fetch_all(db)
    .await?)
}

/// Who a role is given to.
pub enum Subject<'a> {
    /// Everyone with this value in their `groups` claim.
    Group(&'a str),
    /// The person with this id.
    User(&'a str),
}

pub struct NewWorkspace<'a> {
    pub repo: &'a str,
    pub default_branch: &'a str,
    pub created_by: &'a str,
    /// Who can do what in it to start with.
    pub roles: Vec<(Subject<'a>, Role)>,
}

/// Returns `false` if there already is a workspace with the repository's name.
pub async fn create_workspace(db: &PgPool, new: NewWorkspace<'_>) -> Result<bool> {
    let mut tx = db.begin().await?;
    let id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO workspaces (repo, default_branch, created_by)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING id",
    )
    .bind(new.repo)
    .bind(new.default_branch)
    .bind(new.created_by)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(id) = id else { return Ok(false) };
    for (subject, role) in new.roles {
        let (subject_type, subject) = match subject {
            Subject::Group(name) => ("group", name),
            Subject::User(id) => ("user", id),
        };
        sqlx::query(
            "INSERT INTO workspace_roles (workspace_id, subject_type, subject, role)
             VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(subject_type)
        .bind(subject)
        .bind(role)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn draft_descriptions(db: &PgPool, workspace_id: Uuid) -> Result<bool> {
    let on = sqlx::query_scalar("SELECT draft_descriptions FROM workspaces WHERE id = $1")
        .bind(workspace_id)
        .fetch_one(db)
        .await?;
    Ok(on)
}

pub async fn set_draft_descriptions(db: &PgPool, workspace_id: Uuid, on: bool) -> Result<()> {
    sqlx::query("UPDATE workspaces SET draft_descriptions = $2 WHERE id = $1")
        .bind(workspace_id)
        .bind(on)
        .execute(db)
        .await?;
    Ok(())
}

/// The id of a git commit, as the database's `git_id` holds it.
#[derive(Debug, Clone, Copy)]
pub struct GitId(pub Oid);

impl TryFrom<String> for GitId {
    type Error = git2::Error;

    fn try_from(id: String) -> Result<Self, git2::Error> {
        Ok(Self(Oid::from_str(&id)?))
    }
}

#[derive(Debug, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct EditSession {
    pub id: Uuid,
    pub title: String,
    #[serde(skip)]
    #[sqlx(try_from = "String")]
    pub open_commit: GitId,
    pub created_by_name: Option<String>,
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    pub last_activity_at: OffsetDateTime,
}

/// Selects an `EditSession`, followed by the given `WHERE …` clause.
macro_rules! select_session {
    ($rest:literal) => {
        concat!(
            "SELECT s.id, s.title, s.open_commit, u.name AS created_by_name,
                    s.created_at, s.last_activity_at
             FROM edit_sessions s LEFT JOIN users u ON u.id = s.created_by ",
            $rest
        )
    };
}

/// The workspace's sessions, the one used last first.
pub async fn sessions(db: impl PgExecutor<'_>, workspace_id: Uuid) -> Result<Vec<EditSession>> {
    Ok(sqlx::query_as(select_session!(
        "WHERE s.workspace_id = $1 ORDER BY s.last_activity_at DESC"
    ))
    .bind(workspace_id)
    .fetch_all(db)
    .await?)
}

/// A session, only if it belongs to the workspace.
pub async fn session(db: &PgPool, workspace_id: Uuid, id: Uuid) -> Result<Option<EditSession>> {
    Ok(
        sqlx::query_as(select_session!("WHERE s.workspace_id = $1 AND s.id = $2"))
            .bind(workspace_id)
            .bind(id)
            .fetch_optional(db)
            .await?,
    )
}

/// Held until the returned transaction ends: one caller at a time decides
/// whether the workspace needs a new session. Queries made meanwhile go
/// through the transaction, and those waiting give their connection back
/// between tries, so a crowd can't use up the pool.
pub async fn lock_sessions(
    db: &PgPool,
    workspace_id: Uuid,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    loop {
        let mut tx = db.begin().await?;
        let locked: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0))")
                .bind(workspace_id.to_string())
                .fetch_one(&mut *tx)
                .await?;
        if locked {
            return Ok(tx);
        }
        tx.rollback().await?;
        tokio::time::sleep(LOCK_RETRY).await;
    }
}

pub async fn create_edit_session(
    db: impl PgExecutor<'_>,
    id: Uuid,
    workspace_id: Uuid,
    title: &str,
    open_commit: Oid,
    created_by: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO edit_sessions (id, workspace_id, title, open_commit, created_by)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(title)
    .bind(open_commit.to_string())
    .bind(created_by)
    .execute(db)
    .await?;
    Ok(())
}

/// Records an edit: the session is active.
pub async fn record_edit(db: &PgPool, session_id: Uuid) -> Result<()> {
    sqlx::query("UPDATE edit_sessions SET last_activity_at = now() WHERE id = $1")
        .bind(session_id)
        .execute(db)
        .await?;
    Ok(())
}

/// The session's open commit goes from `from` to `to`. Fails if it isn't at
/// `from`, as whatever was done to it since would be lost.
pub async fn replace_open_commit(db: &PgPool, session_id: Uuid, from: Oid, to: Oid) -> Result<()> {
    let done =
        sqlx::query("UPDATE edit_sessions SET open_commit = $3 WHERE id = $1 AND open_commit = $2")
            .bind(session_id)
            .bind(from.to_string())
            .bind(to.to_string())
            .execute(db)
            .await?;
    ensure!(
        done.rows_affected() == 1,
        "session {session_id} isn't at {from} any more"
    );
    Ok(())
}

pub async fn open_commit(db: &PgPool, session_id: Uuid) -> Result<Oid> {
    let id: String = sqlx::query_scalar("SELECT open_commit FROM edit_sessions WHERE id = $1")
        .bind(session_id)
        .fetch_one(db)
        .await?;
    Ok(Oid::from_str(&id)?)
}

#[derive(Debug, sqlx::FromRow)]
pub struct OpenCommit {
    pub id: Uuid,
    pub workspace_id: Uuid,
    #[sqlx(try_from = "String")]
    pub open_commit: GitId,
}

/// Every session's open commit.
pub async fn open_commits(db: &PgPool) -> Result<Vec<OpenCommit>> {
    let all = sqlx::query_as("SELECT id, workspace_id, open_commit FROM edit_sessions");
    Ok(all.fetch_all(db).await?)
}

pub async fn workspace_ids(db: &PgPool) -> Result<Vec<Uuid>> {
    let all = sqlx::query_scalar("SELECT id FROM workspaces");
    Ok(all.fetch_all(db).await?)
}

#[derive(Debug, sqlx::FromRow)]
pub struct WorkspaceRepo {
    pub id: Uuid,
    pub repo: String,
    pub default_branch: String,
}

/// Workspaces with at least one session.
pub async fn workspaces_being_edited(db: &PgPool) -> Result<Vec<WorkspaceRepo>> {
    Ok(sqlx::query_as(
        "SELECT w.id, w.repo, w.default_branch FROM workspaces w
         WHERE EXISTS (SELECT 1 FROM edit_sessions s WHERE s.workspace_id = w.id)",
    )
    .fetch_all(db)
    .await?)
}

pub async fn workspace_by_repo(db: &PgPool, repo: &str) -> Result<Option<WorkspaceRepo>> {
    Ok(sqlx::query_as(
        "SELECT id, repo, default_branch FROM workspaces WHERE lower(repo) = lower($1)",
    )
    .bind(repo)
    .fetch_optional(db)
    .await?)
}
