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
    let updates =
        sqlx::query_scalar("SELECT update FROM live_doc_updates WHERE doc_id = $1 ORDER BY id")
            .bind(doc_id)
            .fetch_all(db)
            .await?;
    Ok(Some(StoredDoc {
        doc_id,
        snapshot,
        updates,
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

pub async fn append_live_update(db: &PgPool, doc_id: Uuid, update: &[u8]) -> Result<()> {
    sqlx::query("INSERT INTO live_doc_updates (doc_id, update) VALUES ($1, $2)")
        .bind(doc_id)
        .bind(update)
        .execute(db)
        .await?;
    Ok(())
}

/// Replaces the snapshot with one that already includes every logged update.
pub async fn compact_live_doc(db: &PgPool, doc_id: Uuid, snapshot: &[u8]) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("UPDATE live_docs SET snapshot = $2, updated_at = now() WHERE doc_id = $1")
        .bind(doc_id)
        .bind(snapshot)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM live_doc_updates WHERE doc_id = $1")
        .bind(doc_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Forgets a live document and its updates.
pub async fn delete_live_doc(db: &PgPool, doc_id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM live_docs WHERE doc_id = $1")
        .bind(doc_id)
        .execute(db)
        .await?;
    Ok(())
}

/// Paths with updates logged since their snapshot: edits that may not be in git yet.
pub async fn live_docs_with_updates(db: &PgPool, session_id: Uuid) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT path FROM live_docs d
         WHERE session_id = $1
           AND EXISTS (SELECT 1 FROM live_doc_updates u WHERE u.doc_id = d.doc_id)",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?)
}

/// Moves the live documents at `from`, or under it if it is a folder, to `to`,
/// keeping their ids: they are the same documents under a new name.
pub async fn move_live_docs(db: &PgPool, session_id: Uuid, from: &str, to: &str) -> Result<()> {
    let (from_folder, to_folder) = (format!("{from}/"), format!("{to}/"));
    let mut tx = db.begin().await?;
    // Leftovers of files that used to be at the target.
    sqlx::query(
        "DELETE FROM live_docs
         WHERE session_id = $1 AND (path = $2 OR starts_with(path, $3))",
    )
    .bind(session_id)
    .bind(to)
    .bind(&to_folder)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE live_docs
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

/// Where the document `doc_id` lives now, if the session still has it.
pub async fn live_doc_path(db: &PgPool, session_id: Uuid, doc_id: Uuid) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT path FROM live_docs WHERE session_id = $1 AND doc_id = $2")
            .bind(session_id)
            .bind(doc_id)
            .fetch_optional(db)
            .await?,
    )
}
