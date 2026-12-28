//! Replacing whole files in a session's open commit: restoring, discarding and
//! settling a conflict are all this.

use std::collections::BTreeSet;

use git2::{Oid, Repository};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::{ApiError, author, exclusive, in_repo};
use crate::{
    AppState,
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Entry, FileIds, Open},
    },
    open_commit,
};

/// What to make of an open commit.
pub struct Amend {
    pub to: Open,
    /// The conflicts with main whose session side this replaces.
    pub settles: Vec<Settles>,
}

impl From<Open> for Amend {
    fn from(to: Open) -> Self {
        Self {
            to,
            settles: Vec::new(),
        }
    }
}

pub struct Settles {
    /// Where the conflict was listed.
    pub path: String,
    /// What main calls the file; `None` if it deleted it.
    pub main_path: Option<String>,
}

pub enum Amended {
    Done(Done),
    /// All of it was like that already.
    Unchanged,
    /// Some of what it would replace isn't what the person saw. Nothing was done.
    Changed(Vec<Changed>),
}

impl Amended {
    /// What was done, if anything had to be. If the person saw something else,
    /// `refusal` is the answer, with the files that are different.
    pub fn done(self, mut refusal: serde_json::Value) -> Result<Option<Done>, ApiError> {
        match self {
            Self::Done(done) => Ok(Some(done)),
            Self::Unchanged => Ok(None),
            Self::Changed(changed) => {
                refusal["changed"] = json!(changed);
                Err(ApiError::Conflict(refusal))
            }
        }
    }
}

pub struct Done {
    /// The session's open commit now.
    pub open: Oid,
    /// The files that are different, by the names they had and have.
    pub paths: Vec<String>,
    /// The commit that has what was replaced, if anything was.
    pub kept: Option<Oid>,
    /// The files that commit was made for, by the names they had.
    replaced: Vec<String>,
}

impl Done {
    /// The commit that has the replaced content of this file; `None` if it
    /// wasn't there.
    pub fn kept(&self, path: &str) -> Option<String> {
        let kept = self
            .kept
            .filter(|_| self.replaced.iter().any(|p| p == path));
        kept.map(|commit| commit.to_string())
    }
}

/// A file that would be replaced and that isn't what the person saw.
#[derive(Serialize)]
pub struct Changed {
    path: String,
    /// The names of those whose edits it can be: who made its uncommitted
    /// changes, and the commits to it since.
    edited_by: Vec<String>,
}

/// Makes of the session's open commit what `decide` says, or refuses with its
/// error. What people typed is in the commit it is given. Nothing is done if
/// a file it would change is something else than in the commit `seen`, if given.
/// What is replaced is kept first, and `user` is credited for what changed.
/// `decide` also answers with what the caller has to know either way.
pub async fn amend<T: Send + 'static>(
    state: &AppState,
    (session, repo): (Uuid, &RepoHandle),
    user: &User,
    seen: Option<Oid>,
    decide: impl FnOnce(&Repository, Open) -> Result<(T, Amend), ApiError> + Send + 'static,
) -> Result<(T, Amended), ApiError> {
    let user = user.clone();
    exclusive(state, repo, session, move |db, repo, open| async move {
        let (answer, amend) = in_repo(&repo, move |r| decide(r, open)).await?;
        let to = amend.to;
        if to == open {
            return Ok(((answer, Amended::Unchanged), None));
        }
        let paths = repo.run(move |r| {
            let changed = ops::changed_files(r, open.id, to.id)?.into_iter();
            Ok(changed.map(|file| file.path).collect::<Vec<_>>())
        });
        let paths = paths.await?;
        if let Some(seen) = seen {
            let changed = changed_since(&db, &repo, session, open, seen, paths.clone()).await?;
            if !changed.is_empty() {
                return Ok(((answer, Amended::Changed(changed)), None));
            }
        }
        let mut settled = Vec::new();
        for settles in amend.settles {
            let path = settles.path.clone();
            let ids = repo.run(move |r| Ok(ids_at(&open.file_ids(r)?, &path)));
            let ids = ids.await?;
            let authors = db::authors_of(&db, session, Some(&ids)).await?;
            let edited_by = authors.into_iter().map(|author| author.name).collect();
            settled.push((settles, ids, edited_by));
        }
        // Before anything is kept, and not after the files are replaced: failing
        // there would leave the old text in open documents.
        db::record_edit(&db, session).await?;
        let by = user.id.clone();
        let (to, kept, replaced) = repo
            .run(move |r| {
                let by = ops::By {
                    author: &author(&user),
                    user: &user.id,
                };
                keep(r, session, (open, to), settled, by)
            })
            .await?;
        let now = open_commit::replace(&db, &repo, session, open, to, Some(by)).await?;
        let done = Done {
            open: now.open.id,
            paths,
            kept,
            replaced,
        };
        Ok(((answer, Amended::Done(done)), Some(now)))
    })
    .await
}

/// The files at `path`: the one there or that was, or all in that folder.
fn ids_at(files: &FileIds, path: &str) -> Vec<Uuid> {
    let is_inside = |id: &Uuid| files.path(*id).is_some_and(|p| ops::is_inside(p, path));
    let inside = files.iter().map(|(id, _)| id).filter(is_inside);
    inside.chain(files.find(path)).collect()
}

/// Keeps what is replaced when `open` becomes `to`. `settled` are the conflicts
/// that this ends, each with the ids of its files and who edited the session's side.
/// Answers with `to`, where those sides wait for a commit, the commit that has what is
/// replaced, if there is something, and the files, by the names they had.
fn keep(
    r: &Repository,
    session: Uuid,
    (open, to): (Open, Open),
    settled: Vec<(Settles, Vec<Uuid>, Vec<String>)>,
    by: ops::By,
) -> anyhow::Result<(Open, Option<Oid>, Vec<String>)> {
    let (files, files_now) = (open.file_ids(r)?, to.file_ids(r)?);
    let name_now = |path: &str| {
        let now = files.at(path).and_then(|id| files_now.path(id));
        now.unwrap_or(path).to_owned()
    };
    let (mut last_kept, mut all_replaced) = (None, Vec::new());
    let (mut done, mut waiting) = (BTreeSet::new(), Vec::new());
    for (settles, ids, edited_by) in settled {
        // What the session had: its file, or every file in its folder. Taking
        // main's side can give it main's name.
        let had = ops::files_at(r, open.id, &settles.path)?;
        let (mut files, mut replaced, mut replaced_now) = (Vec::new(), Vec::new(), Vec::new());
        for (path, entry) in had {
            done.insert(path.clone());
            let now = name_now(&path);
            if ops::file_entry(r, to.id, &now)? != Some(entry) {
                replaced.push(path);
                replaced_now.push(now.clone());
            }
            files.push((now, entry));
        }
        let path = name_now(&settles.path);
        let side = ops::OurSide {
            main: open.main,
            path: path.clone(),
            main_path: settles.main_path.clone(),
            files,
            edited_by,
        };
        let kept = ops::keep_settled(r, session, side, &replaced_now, by, None)?;
        let mains = settles.main_path.as_deref();
        waiting.push(ops::Waiting {
            commit: kept,
            ids,
            file: files_now.find(&path),
            main_file: mains.and_then(|path| files_now.from(path)),
        });
        if !replaced.is_empty() {
            last_kept = Some(kept);
            all_replaced.extend(replaced);
        }
    }
    let mut had: Vec<(String, Entry)> = Vec::new();
    for file in ops::changed_files(r, open.id, to.id)? {
        if done.contains(&file.path) {
            continue;
        }
        let entry = ops::file_entry(r, open.id, &file.path)?;
        had.extend(entry.map(|entry| (file.path, entry)));
    }
    let replaced: Vec<String> = had.iter().map(|(path, _)| path.clone()).collect();
    for (path, _) in &mut had {
        // Kept by the name it has from now on, unless another file had that or
        // a folder there: one commit can't have both.
        let now = name_now(path);
        let is_taken = |p: &String| *p == now || ops::is_inside(p, &now) || ops::is_inside(&now, p);
        if !replaced.iter().any(is_taken) {
            *path = now;
        }
    }
    let kept = ops::keep_replaced(r, session, open, had, by)?;
    all_replaced.extend(replaced);
    let to = to.with_waiting(r, waiting)?;
    Ok((to, last_kept.or(kept), all_replaced))
}

/// Which of these files are something else in the open commit than in `seen`,
/// a commit. All of them, if there is no such commit (any more).
async fn changed_since(
    db: &sqlx::PgPool,
    repo: &RepoHandle,
    session: Uuid,
    open: Open,
    seen: Oid,
    paths: Vec<String>,
) -> anyhow::Result<Vec<Changed>> {
    let changed =
        repo.read_history(move |r, changes| ops::changed_since(r, changes, seen, open, paths));
    let files = repo.run(move |r| open.file_ids(r)).await?;
    let mut all = Vec::new();
    for (path, mut edited_by) in changed.await? {
        let id = files.find(&path);
        for db::Author { name, .. } in db::authors_of(db, session, Some(id.as_slice())).await? {
            if !edited_by.contains(&name) {
                edited_by.push(name);
            }
        }
        all.push(Changed { path, edited_by });
    }
    Ok(all)
}
