//! Who changed a session's files. Written with the open commit, in
//! `replace_open_commit`.

use std::collections::BTreeSet;

use anyhow::Result;
use sqlx::PgPool;
use uuid::Uuid;

/// Someone who has signed in here.
#[derive(sqlx::FromRow)]
pub struct Author {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
}

/// The ids of files, each with that of someone who changed it.
pub type Authors = BTreeSet<(Uuid, String)>;

/// Who changed each file that the open commit changes.
pub async fn open_commit_authors(db: &PgPool, session_id: Uuid) -> Result<Authors> {
    let authors: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT file_id, user_id FROM open_commit_authors WHERE session_id = $1")
            .bind(session_id)
            .fetch_all(db)
            .await?;
    Ok(authors.into_iter().collect())
}

/// The people who made the uncommitted changes to these files, earliest in the
/// alphabet first. All files, if `files` is `None`.
pub async fn authors_of(
    db: &PgPool,
    session_id: Uuid,
    files: Option<&[Uuid]>,
) -> Result<Vec<Author>> {
    Ok(sqlx::query_as(
        "SELECT DISTINCT u.id, u.name, u.email, u.avatar_url
         FROM open_commit_authors a JOIN users u ON u.id = a.user_id
         WHERE a.session_id = $1 AND ($2::uuid[] IS NULL OR a.file_id = ANY($2))
         ORDER BY u.name, u.id",
    )
    .bind(session_id)
    .bind(files)
    .fetch_all(db)
    .await?)
}

/// Everyone, to tell who the names in git are.
pub async fn people(db: &PgPool) -> Result<Vec<Author>> {
    Ok(
        sqlx::query_as("SELECT id, name, email, avatar_url FROM users")
            .fetch_all(db)
            .await?,
    )
}
