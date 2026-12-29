//! Moving a session on to another open commit, with all that Postgres keeps of its files.

use anyhow::{Result, ensure};
use git2::Oid;
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use super::Authors;

/// What a document is after its session's files changed.
#[derive(Debug, Clone)]
pub enum DocumentNow {
    /// It has the text that git has now.
    Snapshot(Vec<u8>),
    /// The session has no such file any more, not even a deleted one.
    Gone,
}

/// Points the session at the open commit `to` instead of `from`, in one step
/// with what goes along: `documents` that changed, and `authors`, who changed
/// what and when. A document with a new snapshot has no edits that git lacks any more.
/// Fails if the session isn't at `from`, as whatever was done to it since would
/// be lost.
pub async fn replace_open_commit(
    db: &PgPool,
    session_id: Uuid,
    from: Oid,
    to: Oid,
    documents: &[(Uuid, DocumentNow)],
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

    for (id, document) in documents {
        let DocumentNow::Snapshot(snapshot) = document else {
            sqlx::query("DELETE FROM documents WHERE id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            continue;
        };
        sqlx::query("UPDATE documents SET snapshot = $2 WHERE id = $1")
            .bind(id)
            .bind(snapshot)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM document_updates WHERE document_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }

    let (files, (users, times)): (Vec<Uuid>, (Vec<&str>, Vec<OffsetDateTime>)) = authors
        .iter()
        .map(|((file, user), edited_at)| (*file, (user.as_str(), *edited_at)))
        .unzip();
    sqlx::query("DELETE FROM open_commit_authors WHERE session_id = $1")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO open_commit_authors (session_id, file_id, user_id, edited_at)
         SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::timestamptz[])",
    )
    .bind(session_id)
    .bind(&files)
    .bind(&users)
    .bind(&times)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
