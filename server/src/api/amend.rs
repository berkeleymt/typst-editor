//! Replacing whole files in a session's open commit: restoring, discarding and
//! settling a conflict are all this.

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;
use uuid::Uuid;

use super::{author, ctx, open_now};
use crate::{
    AppState,
    db::{self, EditSession, User},
    git::{
        RepoHandle,
        ops::{self, Documents, Entry, Open},
    },
    open_commit::{self, Replaced},
};

/// What to make of an open commit.
pub struct Amend {
    pub to: Open,
    /// Files that `to` has under another name.
    pub renamed: Documents,
    /// The conflicts with main whose session side this replaces.
    pub settles: Vec<Settles>,
}

impl From<Open> for Amend {
    fn from(to: Open) -> Self {
        Self {
            to,
            renamed: Documents::new(),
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

/// What came of it with what `decide` said besides, or why it refused.
type Answer<T, E> = Result<(T, Amended), E>;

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
/// reason. What people typed is in the commit it is given. Nothing is done if
/// a file it would change is something else than in the commit `seen`, if given.
/// What is replaced is kept first, and `user` is credited for what changed.
/// `decide` also answers with what the caller has to know either way.
pub async fn amend<T, E>(
    state: &AppState,
    (session, repo): (&EditSession, &RepoHandle),
    user: &User,
    seen: Option<Oid>,
    decide: impl FnOnce(&Repository, Open) -> Result<Result<(T, Amend), E>> + Send + 'static,
) -> Result<Answer<T, E>>
where
    T: Send + 'static,
    E: Send + 'static,
{
    let ctx = ctx(session, repo);
    let (db, repo, session) = (state.db.clone(), repo.clone(), session.id);
    let (author, by, replacer) = (author(user), user.id.clone(), user.id.clone());
    let job = move || async move {
        let done: Result<(Answer<T, E>, Option<Replaced>)> = async {
            let open = open_now(&db, &repo, session).await?;
            let (answer, amend) = match repo.run(move |r| decide(r, open)).await? {
                Ok(decided) => decided,
                Err(refused) => return Ok((Err(refused), None)),
            };
            let to = amend.to;
            if to == open {
                return Ok((Ok((answer, Amended::Unchanged)), None));
            }
            let paths = repo.run(move |r| {
                let changed = ops::changed_files(r, open.id, to.id)?.into_iter();
                Ok(changed.map(|file| file.path).collect::<Vec<_>>())
            });
            let paths = paths.await?;
            if let Some(seen) = seen {
                let changed = changed_since(&db, &repo, session, open, seen, paths.clone()).await?;
                if !changed.is_empty() {
                    return Ok((Ok((answer, Amended::Changed(changed))), None));
                }
            }
            let mut edited_by = Vec::new();
            for settles in &amend.settles {
                let files = std::slice::from_ref(&settles.path);
                let authors = db::authors_of(&db, session, Some(files)).await?;
                edited_by.push(authors.into_iter().map(|(_, name, _)| name).collect());
            }
            // Before anything is kept, and not after the files are replaced: failing
            // there would leave the old text in open documents.
            db::record_edit(&db, session).await?;
            let renamed = amend.renamed.clone();
            let (kept, replaced) = repo
                .run(move |r| {
                    let by = ops::By {
                        author: &author,
                        user: &replacer,
                    };
                    keep(r, session, open, amend, edited_by, by)
                })
                .await?;
            let now =
                open_commit::replace(&db, &repo, session, open, to, renamed, Some(by)).await?;
            let done = Done {
                open: now.open.id,
                paths,
                kept,
                replaced,
            };
            Ok((Ok((answer, Amended::Done(done))), Some(now)))
        }
        .await;
        match done {
            Ok((answer, now)) => (Ok(answer), now),
            Err(e) => (Err(e), None),
        }
    };
    state.collab.exclusive(&ctx, job).await?
}

/// Keeps what `amend` replaces. Answers with the commit that has it, if there is
/// something, and the files, by the names they had.
fn keep(
    r: &Repository,
    session: Uuid,
    open: Open,
    amend: Amend,
    edited_by: Vec<Vec<String>>,
    by: ops::By,
) -> Result<(Option<Oid>, Vec<String>)> {
    let name_now = |path: &str| ops::name_after(&amend.renamed, path).unwrap_or(path.to_owned());
    let (mut settled, mut all_replaced) = (None, Vec::new());
    let mut done = std::collections::BTreeSet::new();
    for (settles, edited_by) in amend.settles.into_iter().zip(edited_by) {
        // What the session had: its file, or every file in its folder. Taking
        // main's side can give it main's name.
        let had = ops::files_at(r, open.id, &settles.path)?;
        let (mut files, mut replaced, mut replaced_now) = (Vec::new(), Vec::new(), Vec::new());
        for (path, entry) in had {
            done.insert(path.clone());
            let now = name_now(&path);
            if ops::file_entry(r, amend.to.id, &now)? != Some(entry) {
                replaced.push(path);
                replaced_now.push(now.clone());
            }
            files.push((now, entry));
        }
        let side = ops::OurSide {
            main: open.main,
            path: name_now(&settles.path),
            main_path: settles.main_path,
            files,
            edited_by,
        };
        let kept = ops::keep_settled(r, session, side, &replaced_now, by, None)?;
        if !replaced.is_empty() {
            settled = Some(kept);
            all_replaced.append(&mut replaced);
        }
    }
    let mut had: Vec<(String, Entry)> = Vec::new();
    for file in ops::changed_files(r, open.id, amend.to.id)? {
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
    Ok((settled.or(kept), all_replaced))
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
) -> Result<Vec<Changed>> {
    let changed =
        repo.read_history(move |r, changes| ops::changed_since(r, changes, seen, open, paths));
    let mut all = Vec::new();
    for (path, mut edited_by) in changed.await? {
        for (_, name, _) in db::authors_of(db, session, Some(std::slice::from_ref(&path))).await? {
            if !edited_by.contains(&name) {
                edited_by.push(name);
            }
        }
        all.push(Changed { path, edited_by });
    }
    Ok(all)
}
