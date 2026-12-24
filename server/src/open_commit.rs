//! Which commit is each session's open one. Its files are in git, and that it
//! is the session's in Postgres. Git comes first both ways: a commit is there
//! to stay before a session points at it, and goes after. A server that dies in
//! between leaves a commit nobody uses, never a session without one.

use std::collections::{BTreeSet, HashMap};

use anyhow::{Context, Result};
use git2::Oid;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    collab::text::{self, set_text, unix_lines},
    db::{self, Authors, DocumentNow},
    git::{
        RepoHandle, Repos,
        ops::{self, Documents},
    },
};

/// What a session's files are after a change.
pub struct Replaced {
    pub open: ops::Open,
    /// The files that are called something else now, or whose document is gone.
    pub renamed: Documents,
    /// The documents that are different now.
    pub documents: Vec<Followed>,
}

/// A document that a change to the session's files changed.
pub struct Followed {
    pub id: Uuid,
    /// The file it is of now; none if that is gone or no longer text.
    pub path: Option<String>,
    /// The edit that makes it read like its file.
    pub edit: Option<Vec<u8>>,
}

/// A document whose text is in the open commit now.
pub struct Saved {
    pub id: Uuid,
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
        return Ok(Replaced {
            open: from,
            renamed,
            documents: Vec::new(),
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
    replace_with(db, repo, session, from, to, renamed, edits, HashMap::new()).await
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
        edits.extend(authors.map(|user| (doc.path.clone(), user)));
        snapshots.insert(doc.id, doc.snapshot);
    }
    let renamed = Documents::new();
    replace_with(db, repo, session, from, to, renamed, edits, snapshots).await
}

/// `edits` are by the paths in `to`, and `typed` the snapshots of the documents
/// with text that is new in it.
#[allow(clippy::too_many_arguments)]
async fn replace_with(
    db: &PgPool,
    repo: &RepoHandle,
    session: Uuid,
    from: ops::Open,
    to: ops::Open,
    renamed: Documents,
    edits: Authors,
    mut typed: HashMap<Uuid, Vec<u8>>,
) -> Result<Replaced> {
    let had = db::documents(db, session).await?;
    let is_typed: BTreeSet<Uuid> = typed.keys().copied().collect();
    let authors = db::open_commit_authors(db, session).await?;
    let (open, renamed, files, authors) = repo
        .run(move |r| {
            let named_now = |(_, path): &(Uuid, String)| ops::name_after(&renamed, path);
            let with_document = had.iter().filter_map(named_now).collect();
            let to = to.following(r, from, &renamed)?;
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
            let renamed = ops::then(renamed, moved);
            let mut files = Vec::new();
            for (id, path) in had {
                // The commit whose file the document reads the same as.
                let same = if is_typed.contains(&id) { to } else { from };
                let now = File::after(r, same.id, &path, open.id, &renamed)?;
                if now != File::Same || is_typed.contains(&id) {
                    files.push((id, path, now));
                }
            }
            Ok((open, renamed, files, authors))
        })
        .await?;
    let (mut stored, mut documents) = (Vec::new(), Vec::new());
    for (id, was, file) in files {
        let mut snapshot = typed.remove(&id);
        let mut edit = None;
        let path = match file {
            File::Gone => None,
            File::Same => Some(was),
            File::At { path, text } => {
                if let Some(text) = text {
                    let doc = match &snapshot {
                        Some(snapshot) => text::read(snapshot, &[])?,
                        None => {
                            let stored = db::load_document(db, session, id).await?;
                            let stored = stored.context("a document went away")?;
                            text::read(&stored.snapshot, &stored.updates)?
                        }
                    };
                    edit = set_text(&doc, &text)?;
                    if edit.is_some() {
                        snapshot = Some(text::whole(&doc));
                    }
                }
                Some(path)
            }
        };
        stored.push(DocumentNow {
            id,
            path: path.clone(),
            snapshot,
        });
        documents.push(Followed { id, path, edit });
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
        renamed,
        documents,
    })
}

/// What became of a document's file.
#[derive(PartialEq)]
enum File {
    Same,
    /// It has this name now, and this text if that is another.
    At {
        path: String,
        text: Option<String>,
    },
    /// It was deleted, or isn't text any more.
    Gone,
}

impl File {
    /// What the file `path` of `before` is in `after`, where files were `renamed`.
    fn after(
        r: &git2::Repository,
        before: Oid,
        path: &str,
        after: Oid,
        renamed: &Documents,
    ) -> Result<Self> {
        let Some(now) = ops::name_after(renamed, path) else {
            return Ok(Self::Gone);
        };
        let entry = ops::file_entry(r, after, &now)?;
        if entry.is_some() && entry == ops::file_entry(r, before, path)? {
            return Ok(if now == path {
                Self::Same
            } else {
                Self::At {
                    path: now,
                    text: None,
                }
            });
        }
        Ok(match text_file(r, after, &now)? {
            None => Self::Gone,
            Some(text) => Self::At {
                path: now,
                text: Some(text),
            },
        })
    }
}

/// The file at `commit`, if it exists and is text, with `\n` line endings: the
/// editor drops each `\r`, so its offsets would not match a text that kept them.
/// Saving what was typed puts `\r\n` back.
pub fn text_file(r: &git2::Repository, commit: Oid, path: &str) -> Result<Option<String>> {
    let bytes = ops::read_file(r, commit, path)?;
    let text = bytes.and_then(|bytes| String::from_utf8(bytes).ok());
    Ok(text.map(|text| unix_lines(&text)))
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
