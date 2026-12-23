//! Moving a session on to another open commit, with all that Postgres keeps by path.

use anyhow::{Result, ensure};
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use crate::git::ops::{Document, Documents};

/// Points the session at the open commit `to` instead of `from`, in one step
/// with what goes along: `renamed` files take their documents, editors and
/// settled conflicts to their new names, and `saved` documents, given with a
/// snapshot, are no newer than git any more. Fails if the session isn't at
/// `from`, as whatever was done to it since would be lost.
pub async fn replace_open_commit(
    db: &PgPool,
    session_id: Uuid,
    from: Oid,
    to: Oid,
    renamed: &Documents,
    saved: &[(Uuid, Vec<u8>)],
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

    for (doc_id, snapshot) in saved {
        sqlx::query("UPDATE live_docs SET snapshot = $2, updated_at = now() WHERE doc_id = $1")
            .bind(doc_id)
            .bind(snapshot)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM live_doc_updates WHERE doc_id = $1")
            .bind(doc_id)
            .execute(&mut *tx)
            .await?;
    }

    let (mut before, mut now, mut dropped) = (Vec::new(), Vec::new(), Vec::new());
    for (path, document) in renamed {
        match document {
            Document::MovedTo(to) => {
                before.push(path.as_str());
                now.push(to.as_str());
            }
            Document::Dropped => dropped.push(path.as_str()),
        }
    }
    sqlx::query("DELETE FROM live_docs WHERE session_id = $1 AND path = ANY($2)")
        .bind(session_id)
        .bind(&dropped)
        .execute(&mut *tx)
        .await?;
    // Files can take each other's names, so all leave the old ones before any
    // takes its new one: no path starts with a slash. What is still at the new
    // names then is left from files that used to be there.
    for [leave, clear, arrive] in [
        [
            "UPDATE live_docs t SET path = '/' || moved.now
             FROM unnest($2::text[], $3::text[]) AS moved (before, now)
             WHERE t.session_id = $1 AND t.path = moved.before",
            "DELETE FROM live_docs WHERE session_id = $1 AND path = ANY($2)",
            "UPDATE live_docs SET path = substr(path, 2)
             WHERE session_id = $1 AND starts_with(path, '/')",
        ],
        [
            "UPDATE file_edits t SET path = '/' || moved.now
             FROM unnest($2::text[], $3::text[]) AS moved (before, now)
             WHERE t.session_id = $1 AND t.path = moved.before",
            "DELETE FROM file_edits WHERE session_id = $1 AND path = ANY($2)",
            "UPDATE file_edits SET path = substr(path, 2)
             WHERE session_id = $1 AND starts_with(path, '/')",
        ],
        [
            "UPDATE settled_conflicts t SET path = '/' || moved.now
             FROM unnest($2::text[], $3::text[]) AS moved (before, now)
             WHERE t.session_id = $1 AND t.path = moved.before",
            "DELETE FROM settled_conflicts WHERE session_id = $1 AND path = ANY($2)",
            "UPDATE settled_conflicts SET path = substr(path, 2)
             WHERE session_id = $1 AND starts_with(path, '/')",
        ],
    ] {
        sqlx::query(leave)
            .bind(session_id)
            .bind(&before)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
        sqlx::query(clear)
            .bind(session_id)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
        sqlx::query(arrive)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
    }
    // Someone looking at an old version may still ask by the old name.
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
    .bind(&before)
    .bind(&now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// The files of the session that have a document.
pub async fn documents(db: &PgPool, session_id: Uuid) -> Result<Vec<String>> {
    let paths = sqlx::query_scalar("SELECT path FROM live_docs WHERE session_id = $1");
    Ok(paths.bind(session_id).fetch_all(db).await?)
}
