//! Which commit is each session's open one. Its files are in git, and that it
//! is the session's in Postgres. Git comes first both ways: a commit is there
//! to stay before a session points at it, and goes after. A server that dies in
//! between leaves a commit nobody uses, never a session without one.

use anyhow::Result;
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    db,
    git::{RepoHandle, Repos, ops},
};

/// Replaces the session's open commit `from` with `to`. Everything that changes
/// a session's files ends here, and holds the session still (see
/// `Collab::exclusive`), so `from` is what the session has.
pub async fn replace(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
) -> Result<()> {
    if from == to {
        return Ok(());
    }
    repo.run(move |r| {
        ops::Open::read(r, to.id)?;
        ops::keep_open(r, session, to.id)
    })
    .await?;
    db::replace_open_commit(db, session, from.id, to.id).await?;
    let let_go = repo.run(move |r| ops::let_go(r, session, from.id)).await;
    if let Err(e) = let_go {
        tracing::warn!(%session, "removing the ref of a replaced open commit: {e:#}");
    }
    Ok(())
}

/// Removes the refs of open commits that no session has. Only while nothing
/// else is running: a new session's commit is in git before the session exists.
pub async fn remove_unused(db: &PgPool, repos: &Repos) -> Result<()> {
    let sessions = db::open_commits(db).await?;
    for workspace in db::workspace_ids(db).await? {
        let used: Vec<(Uuid, Oid)> = sessions
            .iter()
            .filter(|session| session.workspace_id == workspace)
            .map(|session| (session.id, session.open_commit.0))
            .collect();
        let path = repos.path(workspace);
        // What is wrong with one repository must not keep the others from starting.
        let removed = tokio::task::spawn_blocking(move || {
            if !path.exists() {
                return Ok(0);
            }
            ops::remove_unused(&git2::Repository::open_bare(path)?, &used)
        });
        match removed.await? {
            Ok(0) => {}
            Ok(count) => tracing::info!(%workspace, count, "removed refs of unused open commits"),
            Err(e) => tracing::error!(%workspace, "removing refs of unused open commits: {e:#}"),
        }
    }
    Ok(())
}
