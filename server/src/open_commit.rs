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
    git::{
        RepoHandle, Repos,
        ops::{self, Documents},
    },
};

/// What a session's files are after a change.
pub struct Replaced {
    pub open: ops::Open,
    /// Where the documents of files that are called something else now went.
    pub documents: Documents,
}

/// Replaces the session's open commit `from` with `to`, less what isn't a change
/// or a conflict any more. `renamed` are the files `to` has under another name.
/// Everything that changes a session's files ends here, and holds the session
/// still (see `Collab::exclusive`), so `from` is what the session has.
pub async fn replace(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    renamed: Documents,
) -> Result<Replaced> {
    replace_saving(db, repo, session, from, to, renamed, &[]).await
}

/// The same, where `to` has all of the documents `saved`, given with a snapshot.
pub async fn replace_saving(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    renamed: Documents,
    saved: &[(Uuid, Vec<u8>)],
) -> Result<Replaced> {
    if to == from && saved.is_empty() {
        let documents = renamed;
        return Ok(Replaced {
            open: from,
            documents,
        });
    }
    let with_document = db::documents(db, session).await?;
    let (open, documents) = repo
        .run(move |r| {
            let named_now = |path: &String| ops::name_after(&renamed, path);
            let with_document = with_document.iter().filter_map(named_now).collect();
            let (open, documents) = to.onto(r, to.main, &with_document)?;
            ops::Open::read(r, open.id)?;
            if open != from {
                ops::keep_open(r, session, open.id)?;
            }
            Ok((open, ops::then(renamed, documents)))
        })
        .await?;
    db::replace_open_commit(db, session, from.id, open.id, &documents, saved).await?;
    if open != from {
        let let_go = repo.run(move |r| ops::let_go(r, session, from.id)).await;
        if let Err(e) = let_go {
            tracing::warn!(%session, "removing the ref of a replaced open commit: {e:#}");
        }
    }
    Ok(Replaced { open, documents })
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
