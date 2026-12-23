//! Live documents: a compacted Yjs snapshot per file, plus the updates since,
//! which are the edits git doesn't have yet.

use anyhow::{Context, Result};
use sqlx::PgPool;
use uuid::Uuid;

pub struct StoredDocument {
    pub path: String,
    pub snapshot: Vec<u8>,
    /// Updates since the snapshot, oldest first.
    pub updates: Vec<Vec<u8>>,
}

/// The session's documents with the files they are of.
pub async fn documents(db: &PgPool, session_id: Uuid) -> Result<Vec<(Uuid, String)>> {
    let documents = sqlx::query_as("SELECT id, path FROM documents WHERE session_id = $1");
    Ok(documents.bind(session_id).fetch_all(db).await?)
}

pub async fn document_at(db: &PgPool, session_id: Uuid, path: &str) -> Result<Option<Uuid>> {
    let id = sqlx::query_scalar("SELECT id FROM documents WHERE session_id = $1 AND path = $2");
    Ok(id.bind(session_id).bind(path).fetch_optional(db).await?)
}

pub async fn load_document(
    db: &PgPool,
    session_id: Uuid,
    id: Uuid,
) -> Result<Option<StoredDocument>> {
    let row: Option<(String, Vec<u8>)> =
        sqlx::query_as("SELECT path, snapshot FROM documents WHERE session_id = $1 AND id = $2")
            .bind(session_id)
            .bind(id)
            .fetch_optional(db)
            .await?;
    let Some((path, snapshot)) = row else {
        return Ok(None);
    };
    let updates = sqlx::query_scalar(
        "SELECT update FROM document_updates WHERE document_id = $1 ORDER BY id",
    )
    .bind(id)
    .fetch_all(db)
    .await?;
    Ok(Some(StoredDocument {
        path,
        snapshot,
        updates,
    }))
}

/// Starts a document for a file that has none, and answers with its id.
pub async fn create_document(
    db: &PgPool,
    session_id: Uuid,
    path: &str,
    snapshot: &[u8],
) -> Result<Uuid> {
    let id = sqlx::query_scalar(
        "INSERT INTO documents (session_id, path, snapshot) VALUES ($1, $2, $3) RETURNING id",
    );
    let id = id.bind(session_id).bind(path).bind(snapshot);
    Ok(id.fetch_one(db).await?)
}

/// Fails if the document is gone.
pub async fn store_update(db: &PgPool, id: Uuid, update: &[u8]) -> Result<()> {
    sqlx::query("INSERT INTO document_updates (document_id, update) VALUES ($1, $2)")
        .bind(id)
        .bind(update)
        .execute(db)
        .await
        .with_context(|| format!("storing an edit to document {id}"))?;
    Ok(())
}

/// Notes that someone opened the document.
pub async fn document_opened(db: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("UPDATE documents SET opened_at = now() WHERE id = $1")
        .bind(id)
        .execute(db)
        .await?;
    Ok(())
}

/// Deletes the session's documents that nobody has opened for 30 days, except
/// `in_use`. The next person to open the file gets a new one.
pub async fn delete_unopened(db: &PgPool, session_id: Uuid, in_use: &[Uuid]) -> Result<()> {
    sqlx::query(
        "DELETE FROM documents d
         WHERE session_id = $1 AND opened_at < now() - interval '30 days' AND id <> ALL($2)
           AND NOT EXISTS (SELECT FROM document_updates u WHERE u.document_id = d.id)",
    )
    .bind(session_id)
    .bind(in_use)
    .execute(db)
    .await?;
    Ok(())
}

/// Documents with updates: edits that may not be in git yet.
pub async fn documents_with_updates(db: &PgPool, session_id: Uuid) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM documents d
         WHERE session_id = $1
           AND EXISTS (SELECT FROM document_updates u WHERE u.document_id = d.id)",
    )
    .bind(session_id)
    .fetch_all(db)
    .await?)
}
