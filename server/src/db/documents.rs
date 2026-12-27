//! Live documents: a compacted Yjs snapshot per file, under the file's id, plus
//! the updates since, which are the edits git doesn't have yet. One stays for as
//! long as the open commit or its base has the file: a browser that still has the
//! old one would mix up the text of another with the same id.

use anyhow::{Context, Result};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(sqlx::FromRow)]
pub struct StoredDocument {
    pub snapshot: Vec<u8>,
    /// Updates since the snapshot, oldest first.
    pub updates: Vec<Vec<u8>>,
}

/// The ids of the session's files that have a document.
pub async fn documents(db: &PgPool, session_id: Uuid) -> Result<Vec<Uuid>> {
    let documents = sqlx::query_scalar("SELECT id FROM documents WHERE session_id = $1");
    Ok(documents.bind(session_id).fetch_all(db).await?)
}

pub async fn load_document(
    db: &PgPool,
    session_id: Uuid,
    id: Uuid,
) -> Result<Option<StoredDocument>> {
    Ok(sqlx::query_as(
        "SELECT d.snapshot,
                ARRAY(SELECT u.update FROM document_updates u
                      WHERE u.document_id = d.id ORDER BY u.id) AS updates
         FROM documents d
         WHERE d.session_id = $1 AND d.id = $2",
    )
    .bind(session_id)
    .bind(id)
    .fetch_optional(db)
    .await?)
}

/// Starts the document of a file that has none.
pub async fn create_document(
    db: &PgPool,
    session_id: Uuid,
    id: Uuid,
    snapshot: &[u8],
) -> Result<()> {
    sqlx::query("INSERT INTO documents (id, session_id, snapshot) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(session_id)
        .bind(snapshot)
        .execute(db)
        .await?;
    Ok(())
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
