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

/// A saved version's content, from any session of the workspace.
pub async fn saved_version_content(
    db: &PgPool,
    workspace_id: Uuid,
    id: Uuid,
) -> Result<Option<Vec<u8>>> {
    Ok(sqlx::query_scalar(
        "SELECT v.content FROM saved_versions v JOIN edit_sessions s ON s.id = v.session_id
         WHERE s.workspace_id = $1 AND v.id = $2",
    )
    .bind(workspace_id)
    .bind(id)
    .fetch_optional(db)
    .await?)
}

/// A saved version as the workspace's history lists it.
#[derive(Debug, sqlx::FromRow)]
pub struct SavedEntry {
    pub id: Uuid,
    pub session_id: Uuid,
    pub path: String,
    pub user_id: String,
    pub user_name: String,
    pub created_at: OffsetDateTime,
}

/// The workspace's saved versions, from every session it has had, newest
/// first: of the files named `paths` if given, inside `folder` if given, and
/// replaced by the person with this id or name if given.
pub async fn workspace_saved_versions(
    db: &PgPool,
    workspace_id: Uuid,
    paths: Option<&[String]>,
    folder: Option<&str>,
    person: Option<&str>,
    name: Option<&str>,
) -> Result<Vec<SavedEntry>> {
    Ok(sqlx::query_as(
        "SELECT v.id, v.session_id, v.path, u.id AS user_id, u.name AS user_name, v.created_at
         FROM saved_versions v
         JOIN edit_sessions s ON s.id = v.session_id
         JOIN users u ON u.id = v.replaced_by
         WHERE s.workspace_id = $1
           AND ($2::text[] IS NULL OR v.path = ANY($2))
           AND ($3::text IS NULL OR starts_with(v.path, $3 || '/'))
           AND ($4::text IS NULL OR u.id = $4)
           AND ($5::text IS NULL OR u.name = $5)
         ORDER BY v.created_at DESC
         LIMIT 2000",
    )
    .bind(workspace_id)
    .bind(paths)
    .bind(folder)
    .bind(person)
    .bind(name)
    .fetch_all(db)
    .await?)
}

/// One of the workspace's saved versions, from any session it has had.
pub async fn workspace_saved_version(
    db: &PgPool,
    workspace_id: Uuid,
    version: Uuid,
) -> Result<Option<SavedEntry>> {
    Ok(sqlx::query_as(
        "SELECT v.id, v.session_id, v.path, u.id AS user_id, u.name AS user_name, v.created_at
         FROM saved_versions v
         JOIN edit_sessions s ON s.id = v.session_id
         JOIN users u ON u.id = v.replaced_by
         WHERE s.workspace_id = $1 AND v.id = $2",
    )
    .bind(workspace_id)
    .bind(version)
    .fetch_optional(db)
    .await?)
}

/// Every path the workspace has a saved version of.
pub async fn workspace_saved_paths(db: &PgPool, workspace_id: Uuid) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT v.path
         FROM saved_versions v
         JOIN edit_sessions s ON s.id = v.session_id
         WHERE s.workspace_id = $1",
    )
    .bind(workspace_id)
    .fetch_all(db)
    .await?)
}

/// The id and name of everyone whose action left a saved version in the workspace.
pub async fn workspace_replacers(db: &PgPool, workspace_id: Uuid) -> Result<Vec<(String, String)>> {
    Ok(sqlx::query_as(
        "SELECT DISTINCT u.id, u.name
         FROM saved_versions v
         JOIN edit_sessions s ON s.id = v.session_id
         JOIN users u ON u.id = v.replaced_by
         WHERE s.workspace_id = $1",
    )
    .bind(workspace_id)
    .fetch_all(db)
    .await?)
}

/// Everyone's id, name and email, to put ids to the names in git.
pub async fn people(db: &PgPool) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as("SELECT id, name, email FROM users")
        .fetch_all(db)
        .await?)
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

/// Drops the renames to `path`, or to files in it if it was a folder, once it
/// is deleted: a file made there later is a new one.
pub async fn forget_renames_to(db: &PgPool, session_id: Uuid, path: &str) -> Result<()> {
    sqlx::query(
        "DELETE FROM session_renames
         WHERE session_id = $1 AND (to_path = $2 OR starts_with(to_path, $2 || '/'))",
    )
    .bind(session_id)
    .bind(path)
    .execute(db)
    .await?;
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
/// `moved` is the `(from, to)` of each file that moved.
pub async fn move_file_edits(
    db: &PgPool,
    session_id: Uuid,
    moved: &[(String, String)],
) -> Result<()> {
    let (from, to): (Vec<&str>, Vec<&str>) =
        moved.iter().map(|(from, to)| (&**from, &**to)).unzip();
    let mut tx = db.begin().await?;
    sqlx::query("DELETE FROM file_edits WHERE session_id = $1 AND path = ANY($2)")
        .bind(session_id)
        .bind(&to)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE file_edits e SET path = moved.now
         FROM unnest($2::text[], $3::text[]) AS moved (before, now)
         WHERE e.session_id = $1 AND e.path = moved.before",
    )
    .bind(session_id)
    .bind(&from)
    .bind(&to)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO past_file_edits (session_id, path, user_id, last_edit_at)
         SELECT e.session_id, moved.now, e.user_id, e.last_edit_at
         FROM past_file_edits e
         JOIN unnest($2::text[], $3::text[]) AS moved (before, now) ON e.path = moved.before
         WHERE e.session_id = $1
         ON CONFLICT (session_id, path, user_id) DO UPDATE
         SET last_edit_at = greatest(past_file_edits.last_edit_at, excluded.last_edit_at)",
    )
    .bind(session_id)
    .bind(&from)
    .bind(&to)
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
    // Kept from the first settlement, like `ours`: later editors, such as
    // whoever writes the merged text, didn't write the session's side.
    sqlx::query(
        "INSERT INTO settled_conflicts
             (session_id, path, ours, base_version, settled_by, edited_by)
         VALUES ($1, $2, $3, $4, $5, ARRAY(
             SELECT u.name FROM file_edits e JOIN users u ON u.id = e.user_id
             WHERE e.session_id = $1 AND e.path = $2
             ORDER BY e.last_edit_at DESC))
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
    type Row = (String, Option<Vec<u8>>, Option<String>, Vec<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT path, ours, base_version, edited_by FROM settled_conflicts
         WHERE session_id = $1 ORDER BY path",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(path, ours, base_version, edited_by)| crate::git::ops::Settled {
                path_before: path.clone(),
                path,
                ours,
                base_version,
                edited_by,
            },
        )
        .collect())
}
