//! Who edited a session's files, and content saved before it was replaced.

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

#[derive(Debug, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct FileEditor {
    pub id: String,
    pub name: String,
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    pub last_edit_at: OffsetDateTime,
}

/// The people who edited `path` in the session, latest first, and the
/// database's clock, which `since` in `file_editors_since` is compared on.
pub async fn file_editors(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
) -> Result<(OffsetDateTime, Vec<FileEditor>)> {
    let now: OffsetDateTime = sqlx::query_scalar("SELECT now()").fetch_one(db).await?;
    let editors = sqlx::query_as(
        "SELECT u.id, u.name, e.last_edit_at
         FROM file_edits e JOIN users u ON u.id = e.user_id
         WHERE e.session_id = $1 AND e.path = $2
         ORDER BY e.last_edit_at DESC",
    )
    .bind(session_id)
    .bind(path)
    .fetch_all(db)
    .await?;
    Ok((now, editors))
}

/// The people other than `except` who edited `path` after `since`.
pub async fn file_editors_since(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    since: OffsetDateTime,
    except: &str,
) -> Result<Vec<FileEditor>> {
    Ok(sqlx::query_as(
        "SELECT u.id, u.name, e.last_edit_at
         FROM file_edits e JOIN users u ON u.id = e.user_id
         WHERE e.session_id = $1 AND e.path = $2 AND e.last_edit_at > $3 AND e.user_id <> $4
         ORDER BY e.last_edit_at DESC",
    )
    .bind(session_id)
    .bind(path)
    .bind(since)
    .bind(except)
    .fetch_all(db)
    .await?)
}

/// A file's content from just before it was replaced.
#[derive(Debug, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct SavedVersion {
    pub id: Uuid,
    pub path: String,
    /// Whose action replaced it.
    pub replaced_by: String,
    #[serde(with = "time::serde::rfc3339")]
    #[ts(type = "string")]
    pub created_at: OffsetDateTime,
}

pub async fn save_version(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    content: &[u8],
    replaced_by: &str,
) -> Result<Uuid> {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO saved_versions (id, session_id, path, content, replaced_by)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(session_id)
    .bind(path)
    .bind(content)
    .bind(replaced_by)
    .execute(db)
    .await?;
    Ok(id)
}

/// The session's saved versions, newest first; of one file if `path` is given.
pub async fn saved_versions(
    db: &PgPool,
    session_id: Uuid,
    path: Option<&str>,
) -> Result<Vec<SavedVersion>> {
    Ok(sqlx::query_as(
        "SELECT v.id, v.path, u.name AS replaced_by, v.created_at
         FROM saved_versions v JOIN users u ON u.id = v.replaced_by
         WHERE v.session_id = $1 AND ($2::text IS NULL OR v.path = $2)
         ORDER BY v.created_at DESC",
    )
    .bind(session_id)
    .bind(path)
    .fetch_all(db)
    .await?)
}

pub async fn saved_version_content(
    db: &PgPool,
    session_id: Uuid,
    id: Uuid,
) -> Result<Option<Vec<u8>>> {
    Ok(
        sqlx::query_scalar("SELECT content FROM saved_versions WHERE session_id = $1 AND id = $2")
            .bind(session_id)
            .bind(id)
            .fetch_optional(db)
            .await?,
    )
}
