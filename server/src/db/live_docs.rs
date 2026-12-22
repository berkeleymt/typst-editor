//! Live document state that has not reached git yet: a compacted Yjs snapshot
//! per file, plus the updates applied since.

use anyhow::Result;
use sqlx::PgPool;
use uuid::Uuid;

pub struct StoredDoc {
    pub doc_id: Uuid,
    pub snapshot: Vec<u8>,
    /// Updates since the snapshot, oldest first.
    pub updates: Vec<Vec<u8>>,
}

pub async fn load_live_doc(db: &PgPool, session_id: Uuid, path: &str) -> Result<Option<StoredDoc>> {
    let row: Option<(Uuid, Vec<u8>)> = sqlx::query_as(
        "SELECT doc_id, snapshot FROM live_docs WHERE session_id = $1 AND path = $2",
    )
    .bind(session_id)
    .bind(path)
    .fetch_optional(db)
    .await?;
    let Some((doc_id, snapshot)) = row else {
        return Ok(None);
    };
    let updates: Vec<(Vec<u8>,)> = sqlx::query_as(
        "SELECT update FROM live_doc_updates WHERE session_id = $1 AND path = $2 ORDER BY id",
    )
    .bind(session_id)
    .bind(path)
    .fetch_all(db)
    .await?;
    Ok(Some(StoredDoc {
        doc_id,
        snapshot,
        updates: updates.into_iter().map(|(u,)| u).collect(),
    }))
}

pub async fn create_live_doc(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    doc_id: Uuid,
    snapshot: &[u8],
) -> Result<()> {
    sqlx::query(
        "INSERT INTO live_docs (session_id, path, doc_id, snapshot) VALUES ($1, $2, $3, $4)",
    )
    .bind(session_id)
    .bind(path)
    .bind(doc_id)
    .bind(snapshot)
    .execute(db)
    .await?;
    Ok(())
}

pub async fn append_live_update(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    update: &[u8],
) -> Result<()> {
    sqlx::query("INSERT INTO live_doc_updates (session_id, path, update) VALUES ($1, $2, $3)")
        .bind(session_id)
        .bind(path)
        .bind(update)
        .execute(db)
        .await?;
    Ok(())
}

/// Replaces the snapshot with one that already includes every logged update.
pub async fn compact_live_doc(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    snapshot: &[u8],
) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("UPDATE live_docs SET snapshot = $3, updated_at = now() WHERE session_id = $1 AND path = $2")
        .bind(session_id)
        .bind(path)
        .bind(snapshot)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM live_doc_updates WHERE session_id = $1 AND path = $2")
        .bind(session_id)
        .bind(path)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Forgets the session's live documents except `keep`; they start again from git.
pub async fn delete_live_docs_except(db: &PgPool, session_id: Uuid, keep: &[String]) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("DELETE FROM live_doc_updates WHERE session_id = $1 AND path <> ALL($2)")
        .bind(session_id)
        .bind(keep)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM live_docs WHERE session_id = $1 AND path <> ALL($2)")
        .bind(session_id)
        .bind(keep)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Forgets the live documents at `path`, or under it if it is a folder, except `keep`.
pub async fn delete_live_docs_under(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    keep: &[String],
) -> Result<()> {
    let folder = format!("{path}/");
    let mut tx = db.begin().await?;
    sqlx::query(
        "DELETE FROM live_doc_updates
         WHERE session_id = $1 AND (path = $2 OR starts_with(path, $3)) AND path <> ALL($4)",
    )
    .bind(session_id)
    .bind(path)
    .bind(&folder)
    .bind(keep)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM live_docs
         WHERE session_id = $1 AND (path = $2 OR starts_with(path, $3)) AND path <> ALL($4)",
    )
    .bind(session_id)
    .bind(path)
    .bind(&folder)
    .bind(keep)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Paths with updates logged since their snapshot: edits that may not be in git yet.
pub async fn live_docs_with_updates(db: &PgPool, session_id: Uuid) -> Result<Vec<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT DISTINCT path FROM live_doc_updates WHERE session_id = $1")
            .bind(session_id)
            .fetch_all(db)
            .await?;
    Ok(rows.into_iter().map(|(p,)| p).collect())
}
