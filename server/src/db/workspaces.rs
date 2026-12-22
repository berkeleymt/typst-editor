//! Workspaces, their roles, and collaboration sessions.

use anyhow::Result;
use serde::Serialize;
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use super::User;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct WorkspaceSummary {
    pub slug: String,
    pub name: String,
    pub repo: String,
}

/// The workspaces the person holds any role in.
pub async fn workspaces_for(db: &PgPool, user: &User) -> Result<Vec<WorkspaceSummary>> {
    Ok(sqlx::query_as(
        "SELECT w.slug, w.name, w.repo FROM workspaces w
         WHERE EXISTS (
             SELECT 1 FROM workspace_roles r
             WHERE r.workspace_id = w.id
               AND ((r.subject_type = 'user' AND r.subject = $1)
                 OR (r.subject_type = 'group' AND r.subject = ANY($2))))
         ORDER BY w.name",
    )
    .bind(&user.id)
    .bind(&user.groups.0)
    .fetch_all(db)
    .await?)
}

pub struct NewWorkspace<'a> {
    pub slug: &'a str,
    pub name: &'a str,
    pub repo: &'a str,
    pub default_branch: &'a str,
    pub created_by: &'a str,
    /// `(subject_type, subject, role)` rows to start with.
    pub roles: Vec<(&'a str, &'a str, &'a str)>,
}

/// Returns `false` if the slug or repo is already taken.
pub async fn create_workspace(db: &PgPool, new: NewWorkspace<'_>) -> Result<bool> {
    let mut tx = db.begin().await?;
    let id: Option<(Uuid,)> = sqlx::query_as(
        "INSERT INTO workspaces (slug, name, repo, default_branch, created_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING RETURNING id",
    )
    .bind(new.slug)
    .bind(new.name)
    .bind(new.repo)
    .bind(new.default_branch)
    .bind(new.created_by)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id,)) = id else { return Ok(false) };
    for (subject_type, subject, role) in new.roles {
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

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct EditSession {
    pub id: Uuid,
    pub title: String,
    pub base_commit: String,
    #[serde(skip)]
    pub branch: String,
    pub created_by_name: Option<String>,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub last_activity_at: OffsetDateTime,
}

/// Selects an `EditSession`, followed by the given `WHERE …` clause.
macro_rules! select_session {
    ($rest:literal) => {
        concat!(
            "SELECT s.id, s.title, s.base_commit, s.branch, u.name AS created_by_name,
                    s.created_at, s.last_activity_at
             FROM edit_sessions s LEFT JOIN users u ON u.id = s.created_by ",
            $rest
        )
    };
}

pub async fn open_sessions(db: &PgPool, workspace_id: Uuid) -> Result<Vec<EditSession>> {
    Ok(sqlx::query_as(select_session!(
        "WHERE s.workspace_id = $1 AND s.status = 'open' ORDER BY s.last_activity_at DESC"
    ))
    .bind(workspace_id)
    .fetch_all(db)
    .await?)
}

/// An open session, only if it belongs to the workspace.
pub async fn open_session(
    db: &PgPool,
    workspace_id: Uuid,
    id: Uuid,
) -> Result<Option<EditSession>> {
    Ok(sqlx::query_as(select_session!(
        "WHERE s.workspace_id = $1 AND s.id = $2 AND s.status = 'open'"
    ))
    .bind(workspace_id)
    .bind(id)
    .fetch_optional(db)
    .await?)
}

pub async fn create_edit_session(
    db: &PgPool,
    id: Uuid,
    workspace_id: Uuid,
    title: &str,
    base_commit: &str,
    branch: &str,
    created_by: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO edit_sessions (id, workspace_id, title, base_commit, branch, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(title)
    .bind(base_commit)
    .bind(branch)
    .bind(created_by)
    .execute(db)
    .await?;
    Ok(())
}

/// Records an edit: the session is active, and the person contributed to it.
pub async fn record_edit(db: &PgPool, session_id: Uuid, user_id: &str) -> Result<()> {
    sqlx::query("UPDATE edit_sessions SET last_activity_at = now() WHERE id = $1")
        .bind(session_id)
        .execute(db)
        .await?;
    sqlx::query(
        "INSERT INTO session_contributors (session_id, user_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING",
    )
    .bind(session_id)
    .bind(user_id)
    .execute(db)
    .await?;
    Ok(())
}

/// `(id, name, email)` of everyone who edited since the last commit.
pub async fn contributors(
    db: &PgPool,
    session_id: Uuid,
) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT u.id, u.name, u.email FROM session_contributors c JOIN users u ON u.id = c.user_id
         WHERE c.session_id = $1 ORDER BY c.first_edit_at",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?)
}

/// After a commit: the session now starts from `base_commit`, with no contributors yet.
pub async fn rebase_session(db: &PgPool, session_id: Uuid, base_commit: &str) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query(
        "UPDATE edit_sessions SET base_commit = $2, last_activity_at = now() WHERE id = $1",
    )
    .bind(session_id)
    .bind(base_commit)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM session_contributors WHERE session_id = $1")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn close_session(db: &PgPool, session_id: Uuid) -> Result<()> {
    sqlx::query("UPDATE edit_sessions SET status = 'closed' WHERE id = $1")
        .bind(session_id)
        .execute(db)
        .await?;
    Ok(())
}
