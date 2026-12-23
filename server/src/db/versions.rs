//! Who edited a session's files.

use anyhow::Result;
use serde::Serialize;
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

/// Notes that these people edited `path` just now.
pub async fn record_file_edits(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    user_ids: &[String],
) -> Result<()> {
    sqlx::query(
        "INSERT INTO file_edits (session_id, path, user_id)
         SELECT $1, $2, unnest($3::text[])
         ON CONFLICT (session_id, path, user_id) DO UPDATE SET last_edit_at = now()",
    )
    .bind(session_id)
    .bind(path)
    .bind(user_ids)
    .execute(db)
    .await?;
    Ok(())
}

/// Notes that one person edited `path` just now.
pub async fn record_file_edit(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    user_id: &str,
) -> Result<()> {
    record_file_edits(db, session_id, path, &[user_id.to_owned()]).await
}

/// Credits the editors of `from` with `to` as well, and forgets `from`.
pub async fn merge_file_edits(db: &PgPool, session_id: Uuid, from: &str, to: &str) -> Result<()> {
    sqlx::query(
        "WITH moved AS (
             DELETE FROM file_edits WHERE session_id = $1 AND path = $2
             RETURNING user_id, last_edit_at
         )
         INSERT INTO file_edits (session_id, path, user_id, last_edit_at)
         SELECT $1, $3, user_id, last_edit_at FROM moved
         ON CONFLICT (session_id, path, user_id)
         DO UPDATE SET last_edit_at = EXCLUDED.last_edit_at",
    )
    .bind(session_id)
    .bind(from)
    .bind(to)
    .execute(db)
    .await?;
    Ok(())
}

/// `(id, name, email)` of the people who edited these files since they were
/// last committed, earliest in the alphabet first. All files, if `paths` is `None`.
pub async fn editors_of(
    db: &PgPool,
    session_id: Uuid,
    paths: Option<&[String]>,
) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT DISTINCT u.id, u.name, u.email
         FROM file_edits e JOIN users u ON u.id = e.user_id
         WHERE e.session_id = $1 AND ($2::text[] IS NULL OR e.path = ANY($2))
         ORDER BY u.name, u.id",
    )
    .bind(session_id)
    .bind(paths)
    .fetch_all(db)
    .await?)
}

#[derive(Debug, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct FileEditor {
    pub id: String,
    pub name: String,
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    pub last_edit_at: OffsetDateTime,
}

/// The people who edited `path` in the session, latest first.
pub async fn file_editors(db: &PgPool, session_id: Uuid, path: &str) -> Result<Vec<FileEditor>> {
    Ok(sqlx::query_as(
        "SELECT u.id, u.name, e.last_edit_at
         FROM file_edits e JOIN users u ON u.id = e.user_id
         WHERE e.session_id = $1 AND e.path = $2
         ORDER BY e.last_edit_at DESC",
    )
    .bind(session_id)
    .bind(path)
    .fetch_all(db)
    .await?)
}

/// Everyone's id, name and email, to put ids to the names in git.
pub async fn people(db: &PgPool) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as("SELECT id, name, email FROM users")
        .fetch_all(db)
        .await?)
}

/// These files' changes left the session (committed or discarded): forget who
/// edited them. All files, if `paths` is `None`.
pub async fn forget_file_changes(
    db: &PgPool,
    session_id: Uuid,
    paths: Option<&[String]>,
) -> Result<()> {
    sqlx::query(
        "DELETE FROM file_edits
         WHERE session_id = $1 AND ($2::text[] IS NULL OR path = ANY($2))",
    )
    .bind(session_id)
    .bind(paths)
    .execute(db)
    .await?;
    Ok(())
}
