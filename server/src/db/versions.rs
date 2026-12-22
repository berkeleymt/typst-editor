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

/// Notes that these files were renamed, as `(from, to)`. A file renamed twice
/// keeps its first name as `from`; one renamed back is no longer a rename.
pub async fn record_renames(
    db: &PgPool,
    session_id: Uuid,
    renames: &[(String, String)],
) -> Result<()> {
    let mut tx = db.begin().await?;
    for (from, to) in renames {
        let earlier: Option<String> = sqlx::query_scalar(
            "DELETE FROM session_renames WHERE session_id = $1 AND to_path = $2
             RETURNING from_path",
        )
        .bind(session_id)
        .bind(from)
        .fetch_optional(&mut *tx)
        .await?;
        let origin = earlier.as_ref().unwrap_or(from);
        sqlx::query("DELETE FROM session_renames WHERE session_id = $1 AND to_path = $2")
            .bind(session_id)
            .bind(to)
            .execute(&mut *tx)
            .await?;
        if origin != to {
            sqlx::query(
                "INSERT INTO session_renames (session_id, from_path, to_path) VALUES ($1, $2, $3)",
            )
            .bind(session_id)
            .bind(origin)
            .bind(to)
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// The session's recorded renames, as `(from, to)`.
pub async fn session_renames(db: &PgPool, session_id: Uuid) -> Result<Vec<(String, String)>> {
    Ok(sqlx::query_as(
        "SELECT from_path, to_path FROM session_renames WHERE session_id = $1 ORDER BY to_path",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?)
}

/// These files' changes left the session (committed or discarded): forget who
/// edited them, that they were renamed, and conflicts settled in them. All files, if `paths` is `None`.
pub async fn forget_file_changes(
    db: &PgPool,
    session_id: Uuid,
    paths: Option<&[String]>,
) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query(
        "DELETE FROM file_edits WHERE session_id = $1 AND ($2::text[] IS NULL OR path = ANY($2))",
    )
    .bind(session_id)
    .bind(paths)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM settled_conflicts
         WHERE session_id = $1 AND ($2::text[] IS NULL OR path = ANY($2))",
    )
    .bind(session_id)
    .bind(paths)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM session_renames
         WHERE session_id = $1
           AND ($2::text[] IS NULL OR to_path = ANY($2) OR from_path = ANY($2))",
    )
    .bind(session_id)
    .bind(paths)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Who edited a file goes with it when it, or the folder it is in, is renamed.
pub async fn move_file_edits(db: &PgPool, session_id: Uuid, from: &str, to: &str) -> Result<()> {
    let (from_folder, to_folder) = (format!("{from}/"), format!("{to}/"));
    let mut tx = db.begin().await?;
    sqlx::query(
        "DELETE FROM file_edits
         WHERE session_id = $1 AND (path = $2 OR starts_with(path, $3))",
    )
    .bind(session_id)
    .bind(to)
    .bind(&to_folder)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE file_edits
         SET path = CASE WHEN path = $2 THEN $4 ELSE $5 || substr(path, length($3) + 1) END
         WHERE session_id = $1 AND (path = $2 OR starts_with(path, $3))",
    )
    .bind(session_id)
    .bind(from)
    .bind(&from_folder)
    .bind(to)
    .bind(&to_folder)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Notes that a conflict on `path` was settled, with the session's side as it
/// was. Settling the same file again before it is committed keeps the first:
/// that is the side nobody had touched up yet.
pub async fn record_settled_conflict(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    ours: Option<&[u8]>,
    base_version: Option<&str>,
    settled_by: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO settled_conflicts (session_id, path, ours, base_version, settled_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING",
    )
    .bind(session_id)
    .bind(path)
    .bind(ours)
    .bind(base_version)
    .bind(settled_by)
    .execute(db)
    .await?;
    Ok(())
}

/// The session's settled conflicts that haven't been committed, by path.
pub async fn settled_conflicts(
    db: &PgPool,
    session_id: Uuid,
) -> Result<Vec<crate::git::ops::Settled>> {
    let rows: Vec<(String, Option<Vec<u8>>, Option<String>)> = sqlx::query_as(
        "SELECT path, ours, base_version FROM settled_conflicts
         WHERE session_id = $1 ORDER BY path",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?;
    let mut settled = Vec::new();
    for (path, ours, base_version) in rows {
        let edited_by = file_editors(db, session_id, &path)
            .await?
            .1
            .into_iter()
            .map(|editor| editor.name)
            .collect();
        settled.push(crate::git::ops::Settled {
            path,
            ours,
            base_version,
            edited_by,
        });
    }
    Ok(settled)
}
