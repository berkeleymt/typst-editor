//! Moving a session on to another open commit, with all that Postgres keeps of its files.

use anyhow::{Result, ensure};
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use super::Authors;

/// What a document is after its session's files changed.
#[derive(Debug, Clone)]
pub struct DocumentNow {
    pub id: Uuid,
    /// The file it is of now; none if that is gone or no longer text.
    pub path: Option<String>,
    /// The document as in git now, if this stores it anew.
    pub snapshot: Option<Vec<u8>>,
}

/// Points the session at the open commit `to` instead of `from`, in one step
/// with what goes along: `documents` that changed, and `authors`, who changed
/// what. A document given with a snapshot has no edits that git lacks any more.
/// Fails if the session isn't at `from`, as whatever was done to it since would
/// be lost.
pub async fn replace_open_commit(
    db: &PgPool,
    session_id: Uuid,
    from: Oid,
    to: Oid,
    documents: &[DocumentNow],
    authors: &Authors,
) -> Result<()> {
    let mut tx = db.begin().await?;
    let done =
        sqlx::query("UPDATE edit_sessions SET open_commit = $3 WHERE id = $1 AND open_commit = $2")
            .bind(session_id)
            .bind(from.to_string())
            .bind(to.to_string())
            .execute(&mut *tx)
            .await?;
    ensure!(
        done.rows_affected() == 1,
        "session {session_id} isn't at {from} any more"
    );

    for document in documents {
        let Some(path) = &document.path else {
            sqlx::query("DELETE FROM documents WHERE id = $1")
                .bind(document.id)
                .execute(&mut *tx)
                .await?;
            continue;
        };
        sqlx::query(
            "UPDATE documents SET path = $2, snapshot = coalesce($3, snapshot) WHERE id = $1",
        )
        .bind(document.id)
        .bind(path)
        .bind(&document.snapshot)
        .execute(&mut *tx)
        .await?;
        if document.snapshot.is_some() {
            sqlx::query("DELETE FROM document_updates WHERE document_id = $1")
                .bind(document.id)
                .execute(&mut *tx)
                .await?;
        }
    }

    let (paths, users): (Vec<&str>, Vec<&str>) = authors
        .iter()
        .map(|(path, user)| (path.as_str(), user.as_str()))
        .unzip();
    sqlx::query(
        "DELETE FROM open_commit_authors a
         WHERE session_id = $1 AND NOT EXISTS (
             SELECT FROM unnest($2::text[], $3::text[]) AS now (path, user_id)
             WHERE now.path = a.path AND now.user_id = a.user_id
         )",
    )
    .bind(session_id)
    .bind(&paths)
    .bind(&users)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO open_commit_authors (session_id, path, user_id)
         SELECT $1, * FROM unnest($2::text[], $3::text[])
         ON CONFLICT DO NOTHING",
    )
    .bind(session_id)
    .bind(&paths)
    .bind(&users)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
