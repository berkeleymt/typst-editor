//! Who changed a session's files. Written with the open commit, in
//! `replace_open_commit`.

use std::collections::BTreeSet;

use anyhow::Result;
use sqlx::PgPool;
use uuid::Uuid;

/// Paths, each with the id of someone who changed it.
pub type Authors = BTreeSet<(String, String)>;

/// Who changed each path that a change in the open commit names.
pub async fn open_commit_authors(db: &PgPool, session_id: Uuid) -> Result<Authors> {
    let authors: Vec<(String, String)> =
        sqlx::query_as("SELECT path, user_id FROM open_commit_authors WHERE session_id = $1")
            .bind(session_id)
            .fetch_all(db)
            .await?;
    Ok(authors.into_iter().collect())
}

/// `(id, name, email)` of the people who made the uncommitted changes to these
/// files, earliest in the alphabet first. All files, if `paths` is `None`.
pub async fn authors_of(
    db: &PgPool,
    session_id: Uuid,
    paths: Option<&[String]>,
) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT DISTINCT u.id, u.name, u.email
         FROM open_commit_authors a JOIN users u ON u.id = a.user_id
         WHERE a.session_id = $1 AND ($2::text[] IS NULL OR a.path = ANY($2))
         ORDER BY u.name, u.id",
    )
    .bind(session_id)
    .bind(paths)
    .fetch_all(db)
    .await?)
}

/// Everyone's id, name and email, to put ids to the names in git.
pub async fn people(db: &PgPool) -> Result<Vec<(String, String, Option<String>)>> {
    Ok(sqlx::query_as("SELECT id, name, email FROM users")
        .fetch_all(db)
        .await?)
}
