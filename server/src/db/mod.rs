//! Postgres: who people are and their browser logins. Document content lives in git.

mod authors;
mod convert;
mod documents;
mod open_commits;
mod workspaces;

use anyhow::Result;
use serde::Serialize;
use sqlx::{PgPool, postgres::PgPoolOptions, types::Json};
use time::OffsetDateTime;

use crate::git::Repos;

pub use authors::*;
pub use documents::*;
pub use open_commits::*;
pub use workspaces::*;

/// Connects and brings the tables up to date. `repos` is for the sessions whose
/// changes were in git alone (see `convert`).
pub async fn connect(url: &str, repos: &Repos) -> Result<PgPool> {
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect(url)
        .await?;
    let migrator = sqlx::migrate!();
    // One connection, as migration 12 reads a temporary table made on it.
    let mut conn = pool.acquire().await?;
    migrator.run_to(convert::BEFORE, &mut *conn).await?;
    convert::make_open_commits(&mut conn, repos).await?;
    migrator
        .run_to(convert::BEFORE_REPLACED, &mut *conn)
        .await?;
    convert::keep_saved_versions(&mut conn, repos).await?;
    migrator.run_to(convert::BEFORE_SETTLED, &mut *conn).await?;
    convert::keep_settled_conflicts(&mut conn, repos).await?;
    migrator
        .run_to(convert::BEFORE_DOCUMENTS, &mut *conn)
        .await?;
    convert::bring_documents_in_line(&mut conn, repos).await?;
    migrator.run(&mut *conn).await?;
    drop(conn);
    Ok(pool)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow, ts_rs::TS)]
#[ts(export)]
pub struct User {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    #[ts(type = "string[]")]
    pub groups: Json<Vec<String>>,
}

pub struct UserClaims {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    pub groups: Vec<String>,
}

pub async fn upsert_user(db: &PgPool, c: &UserClaims) -> Result<()> {
    sqlx::query(
        "INSERT INTO users (id, name, email, avatar_url, groups)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE
         SET name = $2, email = $3, avatar_url = $4, groups = $5, last_seen_at = now()",
    )
    .bind(&c.id)
    .bind(&c.name)
    .bind(&c.email)
    .bind(&c.avatar_url)
    .bind(Json(&c.groups))
    .execute(db)
    .await?;
    Ok(())
}

pub async fn create_session(
    db: &PgPool,
    id: &str,
    user_id: &str,
    refresh_token: Option<&[u8]>,
    expires_at: OffsetDateTime,
) -> Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(user_id)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
    // Signing in replaces the person's refresh token at the issuer, for all their browsers.
    sqlx::query("UPDATE users SET refresh_token = $2, refreshed_at = now() WHERE id = $1")
        .bind(user_id)
        .bind(refresh_token)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn session_user(db: &PgPool, session_id: &str) -> Result<Option<User>> {
    Ok(sqlx::query_as(
        "SELECT u.id, u.name, u.email, u.avatar_url, u.groups
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = $1 AND s.expires_at > now()",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await?)
}

/// Claims the refresh of the session's person if it is due, so concurrent
/// requests don't both redeem the same (single-use) refresh token. Returns
/// whose it is and the token.
pub async fn claim_refresh(
    db: &PgPool,
    session_id: &str,
    every_secs: f64,
) -> Result<Option<(String, Vec<u8>)>> {
    let row: Option<(String, Option<Vec<u8>>)> = sqlx::query_as(
        "UPDATE users SET refreshed_at = now()
         WHERE id = (SELECT user_id FROM auth_sessions WHERE id = $1)
           AND refreshed_at < now() - make_interval(secs => $2)
         RETURNING id, refresh_token",
    )
    .bind(session_id)
    .bind(every_secs)
    .fetch_optional(db)
    .await?;
    Ok(row.and_then(|(user_id, token)| Some((user_id, token?))))
}

/// Puts `new` in place of `old`, unless signing in has replaced it since.
pub async fn replace_refresh_token(
    db: &PgPool,
    user_id: &str,
    old: &[u8],
    new: &[u8],
) -> Result<()> {
    sqlx::query("UPDATE users SET refresh_token = $3 WHERE id = $1 AND refresh_token = $2")
        .bind(user_id)
        .bind(old)
        .bind(new)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn delete_session(db: &PgPool, session_id: &str) -> Result<()> {
    sqlx::query("DELETE FROM auth_sessions WHERE id = $1")
        .bind(session_id)
        .execute(db)
        .await?;
    Ok(())
}

/// Signs the person out everywhere, now that `token` was refused, unless
/// signing in has replaced it since.
pub async fn delete_sessions_with_token(db: &PgPool, user_id: &str, token: &[u8]) -> Result<()> {
    sqlx::query(
        "DELETE FROM auth_sessions
         WHERE user_id = (SELECT id FROM users WHERE id = $1 AND refresh_token = $2)",
    )
    .bind(user_id)
    .bind(token)
    .execute(db)
    .await?;
    Ok(())
}

pub async fn delete_expired_sessions(db: &PgPool) -> Result<()> {
    sqlx::query("DELETE FROM auth_sessions WHERE expires_at <= now()")
        .execute(db)
        .await?;
    Ok(())
}
