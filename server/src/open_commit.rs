//! Which commit is each session's open one. Its files are in git, and that it
//! is the session's in Postgres. Git comes first both ways: a commit is there
//! to stay before a session points at it, and goes after. A server that dies in
//! between leaves a commit nobody uses, never a session without one.

use std::collections::{BTreeMap, HashMap};

use anyhow::{Context, Result};
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    collab::text::{self, set_text, unix_lines},
    db::{self, Authors, DocumentNow},
    git::{
        RepoHandle, Repos,
        ops::{self, FileIds},
    },
};

/// What a session's files are after a change.
pub struct Replaced {
    pub open: ops::Open,
    /// The names of files that are called something else now, with those.
    pub moved: BTreeMap<String, String>,
    /// The documents that are different now.
    pub documents: Vec<Followed>,
}

/// A document that a change to the session's files changed.
pub struct Followed {
    pub id: Uuid,
    /// Whether its file was there before and is there now, as text.
    pub was_there: bool,
    pub is_there: bool,
    /// The edit that makes it read like its file.
    pub edit: Option<Vec<u8>>,
}

/// A document whose text is in the open commit now.
pub struct Saved {
    pub id: Uuid,
    pub snapshot: Vec<u8>,
    /// The ids of who typed in it.
    pub authors: Vec<String>,
}

/// Replaces the session's open commit `from` with `to`, less what isn't a change
/// or a conflict any more. `by` is the id of who made all that is different in `to`, if anyone did.
/// Everything that changes a session's files ends here, and holds the session
/// still (see `Collab::exclusive`), so `from` is what the session has.
pub async fn replace(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    by: Option<String>,
) -> Result<Replaced> {
    if to == from {
        return Ok(Replaced {
            open: from,
            moved: BTreeMap::new(),
            documents: Vec::new(),
        });
    }
    let edits = match by {
        Some(by) => {
            let changed = repo.run(move |r| changed_between(r, from, to)).await?;
            changed.into_iter().map(|id| (id, by.clone())).collect()
        }
        None => Authors::new(),
    };
    replace_with(db, repo, session, from, to, edits, HashMap::new()).await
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
    let (mut edits, mut snapshots) = (Authors::new(), HashMap::new());
    for doc in saved {
        let authors = doc.authors.into_iter();
        edits.extend(authors.map(|user| (doc.id, user)));
        snapshots.insert(doc.id, doc.snapshot);
    }
    replace_with(db, repo, session, from, to, edits, snapshots).await
}

/// `typed` are the snapshots of the documents with text that is new in `to`.
async fn replace_with(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    edits: Authors,
    mut typed: HashMap<Uuid, Vec<u8>>,
) -> Result<Replaced> {
    let had = db::documents(db, session).await?;
    let mut authors = db::open_commit_authors(db, session).await?;
    authors.extend(edits);
    let (open, moved, files, authors) = repo
        .run(move |r| {
            let open = to.onto(r, to.main)?;
            ops::Open::read(r, open.id)?;
            if open != from {
                ops::keep_open(r, session, open.id)?;
            }
            let files = ops::Uncommitted::read(r, open)?;
            let changed = files.changed();
            authors.retain(|(id, _)| changed.contains(id));

            let (before, saved, now) = (from.file_ids(r)?, to.file_ids(r)?, files.ids);
            let mut documents = Vec::new();
            for id in had {
                let snapshot = typed.remove(&id);
                // The commit whose file the document reads the same as.
                let same = match snapshot {
                    Some(_) => (to, &saved),
                    None => (from, &before),
                };
                let is_same = entry_of(r, same, id)? == entry_of(r, (open, &now), id)?;
                if !is_same || snapshot.is_some() || now.names(id).is_none() {
                    let was_there = text_of(r, from, &before, id)?.is_some();
                    let text = text_of(r, open, &now, id)?;
                    documents.push((id, now.names(id).is_some(), was_there, text, snapshot));
                }
            }
            let moved = before.iter().filter_map(|(id, names)| {
                let (from, to) = (names.path.clone()?, now.path(id)?);
                (from != to).then(|| (from, to.to_owned()))
            });
            Ok((open, moved.collect(), documents, authors))
        })
        .await?;
    let (mut stored, mut documents) = (Vec::new(), Vec::new());
    for (id, is_known, was_there, text, mut snapshot) in files {
        let mut edit = None;
        if let Some(text) = &text {
            let doc = match &snapshot {
                Some(snapshot) => text::read(snapshot, &[])?,
                None => {
                    let stored = db::load_document(db, session, id).await?;
                    let stored = stored.context("a document went away")?;
                    text::read(&stored.snapshot, &stored.updates)?
                }
            };
            edit = set_text(&doc, text)?;
            if edit.is_some() {
                snapshot = Some(text::whole(&doc));
            }
        }
        match snapshot {
            _ if !is_known => stored.push((id, DocumentNow::Gone)),
            Some(snapshot) => stored.push((id, DocumentNow::Snapshot(snapshot))),
            None => {}
        }
        documents.push(Followed {
            id,
            was_there,
            is_there: text.is_some(),
            edit,
        });
    }
    db::replace_open_commit(db, session, from.id, open.id, &stored, &authors).await?;
    if open != from {
        let let_go = repo.run(move |r| ops::let_go(r, session, from.id)).await;
        if let Err(e) = let_go {
            tracing::warn!(%session, "removing the ref of a replaced open commit: {e:#}");
        }
    }
    Ok(Replaced {
        open,
        moved,
        documents,
    })
}

/// The files that are different in `to`, or called something else.
fn changed_between(r: &git2::Repository, from: ops::Open, to: ops::Open) -> Result<Vec<Uuid>> {
    let (before, now) = (from.file_ids(r)?, to.file_ids(r)?);
    let mut changed = Vec::new();
    for (id, names) in now.iter() {
        let is_same = names.path.as_deref() == before.path(id)
            && entry_of(r, (from, &before), id)? == entry_of(r, (to, &now), id)?;
        if !is_same {
            changed.push(id);
        }
    }
    Ok(changed)
}

fn entry_of(
    r: &git2::Repository,
    (open, files): (ops::Open, &FileIds),
    id: Uuid,
) -> Result<Option<ops::Entry>> {
    let path = files.path(id);
    Ok(path
        .map(|path| ops::file_entry(r, open.id, path))
        .transpose()?
        .flatten())
}

/// What the file `id` says, as in `text_file`.
pub fn text_of(
    r: &git2::Repository,
    open: ops::Open,
    files: &FileIds,
    id: Uuid,
) -> Result<Option<String>> {
    let path = files.path(id);
    Ok(path
        .map(|path| text_file(r, open.id, path))
        .transpose()?
        .flatten())
}

/// The file at `commit`, if it exists and is text, with `\n` line endings: the
/// editor drops each `\r`, so its offsets would not match a text that kept them.
/// Saving what was typed puts `\r\n` back.
pub fn text_file(r: &git2::Repository, commit: Oid, path: &str) -> Result<Option<String>> {
    let bytes = ops::read_file(r, commit, path)?;
    let text = bytes.and_then(|bytes| String::from_utf8(bytes).ok());
    Ok(text.map(|text| unix_lines(&text)))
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
