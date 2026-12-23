//! Which commit is each session's open one. Its files are in git, and that it
//! is the session's in Postgres. Git comes first both ways: a commit is there
//! to stay before a session points at it, and goes after. A server that dies in
//! between leaves a commit nobody uses, never a session without one.

use std::collections::BTreeSet;

use anyhow::Result;
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    db::{self, Authors},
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

/// A document whose text is in the open commit now.
pub struct Saved {
    pub doc_id: Uuid,
    pub path: String,
    pub snapshot: Vec<u8>,
    /// The ids of who typed in it.
    pub authors: Vec<String>,
}

/// Replaces the session's open commit `from` with `to`, less what isn't a change
/// or a conflict any more. `renamed` are the files `to` has under another name.
/// `by` is the id of who made all that is different in `to`, if anyone did.
/// Everything that changes a session's files ends here, and holds the session
/// still (see `Collab::exclusive`), so `from` is what the session has.
pub async fn replace(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    renamed: Documents,
    by: Option<String>,
) -> Result<Replaced> {
    if to == from {
        let documents = renamed;
        return Ok(Replaced {
            open: from,
            documents,
        });
    }
    let edits = repo.run(move |r| {
        let Some(by) = by else {
            return Ok(Authors::new());
        };
        let changed = ops::changed_files(r, from.id, to.id)?.into_iter();
        Ok(changed.map(|file| (file.path, by.clone())).collect())
    });
    let edits = edits.await?;
    replace_with(db, repo, session, from, to, renamed, edits, &[]).await
}

/// The same, where `to` has what was typed in the documents `saved`.
pub async fn replace_typed(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    saved: Vec<Saved>,
) -> Result<Replaced> {
    let (mut edits, mut snapshots) = (Authors::new(), Vec::new());
    for doc in saved {
        let authors = doc.authors.into_iter();
        edits.extend(authors.map(|user| (doc.path.clone(), user)));
        snapshots.push((doc.doc_id, doc.snapshot));
    }
    let renamed = Documents::new();
    replace_with(db, repo, session, from, to, renamed, edits, &snapshots).await
}

/// `edits` are by the paths in `to`.
#[allow(clippy::too_many_arguments)]
async fn replace_with(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    renamed: Documents,
    edits: Authors,
    saved: &[(Uuid, Vec<u8>)],
) -> Result<Replaced> {
    let with_document = db::documents(db, session).await?;
    let authors = db::open_commit_authors(db, session).await?;
    let (open, documents, authors) = repo
        .run(move |r| {
            let named_now = |path: &String| ops::name_after(&renamed, path);
            let with_document = with_document.iter().filter_map(named_now).collect();
            let (open, moved) = to.onto(r, to.main, &with_document)?;
            ops::Open::read(r, open.id)?;
            if open != from {
                ops::keep_open(r, session, open.id)?;
            }
            let edits = on_both_paths(edits, &ops::renames(r, from.base, from.id)?);
            let mut authors = carried(authors, &renamed);
            authors.extend(edits);
            let authors = carried(authors, &moved);
            let authors = on_both_paths(authors, &ops::renames(r, open.base, open.id)?);
            let changed = ops::changed_files(r, open.base, open.id)?;
            let changed: BTreeSet<String> = changed.into_iter().map(|file| file.path).collect();
            let authors: Authors = authors
                .into_iter()
                .filter(|(path, _)| changed.contains(path))
                .collect();
            Ok((open, ops::then(renamed, moved), authors))
        })
        .await?;
    db::replace_open_commit(db, session, from.id, open.id, &documents, &authors, saved).await?;
    if open != from {
        let let_go = repo.run(move |r| ops::let_go(r, session, from.id)).await;
        if let Err(e) = let_go {
            tracing::warn!(%session, "removing the ref of a replaced open commit: {e:#}");
        }
    }
    Ok(Replaced { open, documents })
}

/// Whoever changed a moved file counts for its new name too. They stay at the
/// old one, as rewriting the file later can make this a deleted and an added file.
fn carried(mut authors: Authors, moved: &Documents) -> Authors {
    let arrived: Vec<_> = authors
        .iter()
        .filter_map(|(path, user)| Some((ops::name_after(moved, path)?, user.clone())))
        .collect();
    authors.extend(arrived);
    authors
}

/// Whoever changed a file that the session renamed changed what is at its old
/// name as well: deleted later, only that one is a change.
fn on_both_paths(mut authors: Authors, renames: &[(String, String)]) -> Authors {
    for (from, to) in renames {
        let of_new: Vec<_> = authors
            .iter()
            .filter(|(path, _)| path == to)
            .map(|(_, user)| (from.clone(), user.clone()))
            .collect();
        authors.extend(of_new);
    }
    authors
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
