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

/// The people other than `except` who edited `path` after `since`, also if
/// their changes have been committed or discarded by now.
pub async fn file_editors_since(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    since: OffsetDateTime,
    except: &str,
) -> Result<Vec<FileEditor>> {
    Ok(sqlx::query_as(
        "SELECT u.id, u.name, max(e.last_edit_at) AS last_edit_at
         FROM (SELECT session_id, path, user_id, last_edit_at FROM file_edits
               UNION ALL
               SELECT session_id, path, user_id, last_edit_at FROM past_file_edits) e
         JOIN users u ON u.id = e.user_id
         WHERE e.session_id = $1 AND e.path = $2 AND e.last_edit_at > $3 AND e.user_id <> $4
         GROUP BY u.id, u.name
         ORDER BY last_edit_at DESC",
    )
    .bind(session_id)
    .bind(path)
    .bind(since)
    .bind(except)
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
/// edited them, and conflicts settled in them. All files, if `paths` is `None`.
pub async fn forget_file_changes(
    db: &PgPool,
    session_id: Uuid,
    paths: Option<&[String]>,
) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query(
        "WITH gone AS (
             DELETE FROM file_edits
             WHERE session_id = $1 AND ($2::text[] IS NULL OR path = ANY($2))
             RETURNING session_id, path, user_id, last_edit_at
         )
         INSERT INTO past_file_edits (session_id, path, user_id, last_edit_at)
         SELECT session_id, path, user_id, last_edit_at FROM gone
         ON CONFLICT (session_id, path, user_id) DO UPDATE SET last_edit_at = excluded.last_edit_at",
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
    tx.commit().await?;
    Ok(())
}

/// Notes that a conflict on `path` was settled, with the session's side as it
/// was. Settling the same file again before it is committed keeps the first:
/// that is the side nobody had touched up yet. It was in conflict with the
/// default branch's commit, which has the file at the path given with it.
pub async fn record_settled_conflict(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    ours: Option<&[u8]>,
    ours_mode: i32,
    (main_commit, main_path): (git2::Oid, Option<&str>),
    settled_by: &str,
) -> Result<()> {
    // Kept from the first settlement, like `ours`: later editors, such as
    // whoever writes the merged text, didn't write the session's side.
    sqlx::query(
        "INSERT INTO settled_conflicts
             (session_id, path, ours, main_commit, main_path, settled_by, ours_mode, edited_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY(
             SELECT u.name FROM file_edits e JOIN users u ON u.id = e.user_id
             WHERE e.session_id = $1 AND e.path = $2
             ORDER BY e.last_edit_at DESC))
         ON CONFLICT DO NOTHING",
    )
    .bind(session_id)
    .bind(path)
    .bind(ours)
    .bind(main_commit.to_string())
    .bind(main_path)
    .bind(settled_by)
    .bind(ours_mode)
    .execute(db)
    .await?;
    Ok(())
}

/// The session's settled conflicts that haven't been committed, by path.
pub async fn settled_conflicts(
    db: &PgPool,
    session_id: Uuid,
) -> Result<Vec<crate::git::ops::Settled>> {
    type Row = (
        String,
        Option<Vec<u8>>,
        i32,
        Option<String>,
        Option<String>,
        Vec<String>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT path, ours, ours_mode, main_commit, main_path, edited_by
         FROM settled_conflicts
         WHERE session_id = $1 ORDER BY path",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?;
    rows.into_iter()
        .map(|(path, ours, ours_mode, main, main_path, edited_by)| {
            Ok(crate::git::ops::Settled {
                path,
                ours,
                ours_mode,
                main: main.as_deref().map(git2::Oid::from_str).transpose()?,
                main_path,
                edited_by,
            })
        })
        .collect()
}
