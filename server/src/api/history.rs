//! The workspace's history: what was committed, and what was kept when something
//! replaced it.

use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashMap, HashSet},
    iter,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use axum_extra::extract::Query;
use git2::{Oid, Repository};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    ApiError,
    browse::{commit_now, in_history, main_fetched, main_now, replaced_now},
    clean_paths, email_or_placeholder,
};
use crate::{
    AppState,
    auth::perms::{Access, Read},
    db,
    git::ops::{self, ChangedFile},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/log", get(log))
        .route("/api/w/{workspace}/log/people", get(log_people))
        .route("/api/w/{workspace}/log/paths", get(log_paths))
        .route("/api/w/{workspace}/log/{entry}", get(log_entry))
}

/// Who did something in the workspace's history. `id` is set when the name
/// in git belongs to someone who has signed in here.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct LogAuthor {
    id: Option<String>,
    name: String,
    avatar_url: Option<String>,
}

/// One thing that happened in the workspace, as its history lists it.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum LogEntry {
    /// A commit on a branch. One that settled a conflict has `resolved` set.
    Commit {
        /// The commit's id.
        id: String,
        /// The commit before it, to compare against; `null` for the first.
        parent: Option<String>,
        /// The listed commit its line in the graph leads to, if that isn't its
        /// parent: one that a merge brought in is not listed.
        joins: Option<String>,
        /// Seconds since the Unix epoch.
        #[ts(type = "number")]
        time: i64,
        author: LogAuthor,
        summary: String,
        /// The whole description, for searching.
        #[serde(skip)]
        message: String,
        /// What the description says after its first paragraph, which is the summary.
        body: String,
        files: Vec<ChangedFile>,
        /// What the files asked about that it changed were called in it, or
        /// what they were moved away from.
        paths: Vec<String>,
        resolved: Option<Box<ops::ResolvedConflict>>,
        /// The other branches whose newest commit this is.
        branches: Vec<String>,
        /// Whether it is only on other branches, not on the default one.
        aside: bool,
    },
    /// Files kept from just before a restore, a discard or the settling of a
    /// conflict replaced them.
    Saved {
        /// The id of the commit that has them.
        id: String,
        #[ts(type = "number")]
        time: i64,
        /// Whose action replaced the content.
        author: LogAuthor,
        summary: String,
        files: Vec<ChangedFile>,
        /// The session it was saved in.
        session: Uuid,
    },
}

impl LogEntry {
    /// Whether each word, in lowercase, is somewhere in the entry.
    fn matches(&self, words: &[String]) -> bool {
        let (id, text, author, files, branches) = match self {
            LogEntry::Commit {
                id,
                message,
                author,
                files,
                branches,
                ..
            } => (id, message, author, files, branches.as_slice()),
            LogEntry::Saved {
                id,
                summary,
                author,
                files,
                ..
            } => (id, summary, author, files, &[][..]),
        };
        let mut texts = vec![text.to_lowercase(), author.name.to_lowercase()];
        texts.extend(branches.iter().map(|name| name.to_lowercase()));
        for file in files {
            texts.push(file.path.to_lowercase());
            texts.extend(file.renamed_from().map(str::to_lowercase));
        }
        words
            .iter()
            .all(|word| id.starts_with(word) || texts.iter().any(|text| text.contains(word)))
    }
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct LogPage {
    entries: Vec<LogEntry>,
    /// Every name the files asked about have had; empty when not asking about any.
    names: Vec<String>,
    /// The `offset` of the next page; `null` if this was the last.
    #[ts(type = "number | null")]
    next: Option<usize>,
}

#[derive(Deserialize)]
struct LogQuery {
    /// Only what touched one of these files, followed back through renames, or
    /// something in one of the folders. Each can be given more than once.
    #[serde(default)]
    path: Vec<String>,
    #[serde(default)]
    folder: Vec<String>,
    /// Only what one of these people did, by their id, or one of the authors,
    /// by name, for people who commit from outside.
    #[serde(default)]
    person: Vec<String>,
    #[serde(default)]
    author: Vec<String>,
    /// Only entries with each of these words in the description, the author's
    /// name, a changed file's path or the start of the id.
    q: Option<String>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

/// How many commits back the history looks.
const LOG_DEPTH: usize = 5000;

/// A branch's commits, newest first, less those listed for another one.
struct Branch {
    commits: Vec<ops::LogCommit>,
    /// The listed commit that its line in the graph starts from.
    from: Option<String>,
    /// Whether it isn't the default branch.
    aside: bool,
}

/// What an entry says of a commit besides what the commit itself has.
struct Labels {
    people: People,
    /// The other branches' names and newest commits.
    heads: Vec<(String, Oid)>,
}

fn commit_entry(
    commit: ops::LogCommit,
    Labels { people, heads }: &Labels,
    joins: Option<String>,
    aside: bool,
) -> LogEntry {
    let here = heads
        .iter()
        .filter(|(_, head)| head.to_string() == commit.commit);
    LogEntry::Commit {
        branches: here.map(|(name, _)| name.clone()).collect(),
        author: people.committer(commit.author, &commit.email),
        id: commit.commit,
        parent: commit.parent,
        joins,
        time: commit.time,
        summary: commit.summary,
        body: ops::body_of(&commit.message),
        message: commit.message,
        files: commit.files,
        paths: commit.paths,
        resolved: commit.resolved.map(Box::new),
        aside,
    }
}

fn saved_entry(replaced: &ops::Replaced, people: &People) -> LogEntry {
    let files = replaced.paths.iter().map(|path| ChangedFile {
        path: path.clone(),
        kind: ops::ChangeKind::Modified,
    });
    LogEntry::Saved {
        id: replaced.commit.to_string(),
        time: replaced.time,
        summary: replaced.summary.clone(),
        files: files.collect(),
        author: people.replacer(replaced),
        session: replaced.session,
    }
}

/// Everyone who has signed in here, to tell who did what in the history.
struct People {
    /// Each person's id, by the email addresses they commit under.
    ids: HashMap<String, String>,
    /// The addresses of their avatars, by id.
    avatars: HashMap<String, String>,
}

impl People {
    async fn load(state: &AppState) -> Result<Self, ApiError> {
        let mut ids = HashMap::new();
        let mut avatars = HashMap::new();
        for person in db::people(&state.db).await? {
            let id = person.id;
            ids.insert(email_or_placeholder(&id, None).to_lowercase(), id.clone());
            if let Some(email) = person.email {
                ids.insert(email.to_lowercase(), id.clone());
            }
            if let Some(avatar) = person.avatar_url {
                avatars.insert(id, avatar);
            }
        }
        Ok(Self { ids, avatars })
    }

    fn committer(&self, name: String, email: &str) -> LogAuthor {
        self.author(self.ids.get(&email.to_lowercase()).cloned(), name)
    }

    fn replacer(&self, replaced: &ops::Replaced) -> LogAuthor {
        self.author(Some(replaced.user.clone()), replaced.name.clone())
    }

    fn author(&self, id: Option<String>, name: String) -> LogAuthor {
        let avatar = id.as_ref().and_then(|id| self.avatars.get(id));
        LogAuthor {
            avatar_url: avatar.cloned(),
            id,
            name,
        }
    }
}

/// Everything that happened in the workspace, newest first, in pages: the
/// branches' commits (only the default one's when filtered) and the replaced files of every session.
async fn log(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<LogQuery>,
) -> Result<Json<LogPage>, ApiError> {
    let (paths, folders) = (clean_paths(&query.path)?, clean_paths(&query.folder)?);
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let people = People::load(&state).await?;
    let emails = people
        .ids
        .iter()
        .filter(|(_, id)| query.person.contains(id));
    let filter = ops::LogFilter {
        paths,
        folders,
        emails: emails.map(|(email, _)| email.clone()).collect(),
        people: query.person,
        authors: query.author,
    };
    // A filter is for the files and people of the default branch.
    let has_branches = filter.is_empty();
    // Later pages carry on from what the first one found.
    let (repo, head) = if query.offset == 0 {
        main_fetched(&state, &access.workspace).await?
    } else {
        main_now(&state, &access.workspace).await?
    };
    let (branches, names, saved, heads) = repo
        .read_history(move |r, changes| {
            let (commits, names) = ops::log(r, changes, head, &filter, LOG_DEPTH)?;
            let mut saved = ops::all_replaced(r, changes)?;
            saved.retain(|replaced| filter.keeps_replaced(replaced, &names));
            let (asides, heads) = if has_branches {
                let asides = asides(r, changes, head, &commits)?;
                (asides, ops::other_branches(r)?)
            } else {
                (Vec::new(), Vec::new())
            };
            let main = Branch {
                commits,
                from: None,
                aside: false,
            };
            let branches: Vec<_> = iter::once(main).chain(asides).collect();
            Ok((branches, names, saved, heads))
        })
        .await?;

    let labels = Labels { people, heads };
    let mut entries = in_order(branches, &labels);
    entries.extend(
        saved
            .iter()
            .map(|saved| (saved.time, saved_entry(saved, &labels.people))),
    );
    // Stable, so commits made in the same second stay in the branch's order.
    entries.sort_by_key(|(at, _)| Reverse(*at));

    let words: Vec<String> = query
        .q
        .iter()
        .flat_map(|q| q.split_whitespace())
        .map(str::to_lowercase)
        .collect();
    entries.retain(|(_, entry)| entry.matches(&words));

    let total = entries.len();
    let entries: Vec<LogEntry> = entries
        .into_iter()
        .skip(query.offset)
        .take(limit)
        .map(|(_, entry)| entry)
        .collect();
    let end = query.offset + entries.len();
    Ok(Json(LogPage {
        entries,
        names,
        next: (end < total).then_some(end),
    }))
}

/// The branches besides the default one, which has `commits` listed.
fn asides(
    r: &Repository,
    changes: &ops::ChangesCache,
    head: Oid,
    commits: &[ops::LogCommit],
) -> anyhow::Result<Vec<Branch>> {
    let logs = ops::branch_logs(r, changes, head, LOG_DEPTH)?;
    let all = commits.iter().chain(logs.iter().flatten());
    let listed: HashSet<&str> = all.map(|commit| commit.commit.as_str()).collect();
    let starts = logs.iter().map(|commits| {
        let parent = commits.last().and_then(|first| first.parent.as_deref());
        match parent {
            Some(parent) => ops::first_listed(r, parent, &listed),
            None => Ok(None),
        }
    });
    let starts = starts.collect::<anyhow::Result<Vec<_>>>()?;
    let asides = logs.into_iter().zip(starts).map(|(commits, from)| Branch {
        commits,
        from,
        aside: true,
    });
    Ok(asides.collect())
}

/// The commits of `branches`, each with the time it is sorted by. The later
/// branches' go first, and each branch's stay in its order, newest first: a
/// commit made by a computer whose clock is behind counts as made with the one
/// before, and a branch's first one as made after the one it starts from.
fn in_order(branches: Vec<Branch>, labels: &Labels) -> Vec<(i64, LogEntry)> {
    let mut times: HashMap<String, i64> = HashMap::new();
    // Oldest first until the end, as the times add up.
    let mut entries = Vec::new();
    for Branch {
        commits,
        from,
        aside,
    } in branches
    {
        let start = from.as_ref().and_then(|from| times.get(from));
        let mut at = start.copied().unwrap_or(i64::MIN);
        // Only the first commit joins another line, and only if its parent isn't there to show it.
        let parent = commits.last().and_then(|first| first.parent.clone());
        let mut joins = from.filter(|from| parent.as_ref() != Some(from));
        for commit in commits.into_iter().rev() {
            at = at.max(commit.time);
            times.insert(commit.commit.clone(), at);
            entries.push((at, commit_entry(commit, labels, joins.take(), aside)));
        }
    }
    entries.reverse();
    entries
}

/// Everyone the workspace's history can be filtered by: once each, by name.
async fn log_people(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<Vec<LogAuthor>>, ApiError> {
    let people = People::load(&state).await?;
    let (repo, head) = main_now(&state, &access.workspace).await?;
    let authors = repo
        .read_history(move |r, changes| {
            let authors = ops::authors(r, head, LOG_DEPTH)?.into_iter();
            let authors = authors.map(|(name, email)| people.committer(name, &email));
            let replaced = ops::all_replaced(r, changes)?;
            let replacers = replaced.iter().map(|replaced| people.replacer(replaced));
            Ok(authors.chain(replacers).collect::<Vec<_>>())
        })
        .await?;

    let mut seen = HashSet::new();
    let mut people: Vec<LogAuthor> = authors
        .into_iter()
        .filter(|person| seen.insert(person.id.clone().ok_or_else(|| person.name.clone())))
        .collect();
    people.sort_by_key(|person| person.name.to_lowercase());
    Ok(Json(people))
}

/// Every file the workspace's history can be filtered by, deleted ones included.
async fn log_paths(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<BTreeSet<String>>, ApiError> {
    let (repo, head) = main_now(&state, &access.workspace).await?;
    let paths = repo
        .read_history(move |r, changes| {
            let mut paths = ops::paths(r, changes, head, LOG_DEPTH)?;
            for replaced in ops::all_replaced(r, changes)? {
                paths.extend(replaced.paths.iter().cloned());
            }
            Ok(paths)
        })
        .await?;
    Ok(Json(paths))
}

/// One entry of the workspace's history, by its commit's id.
async fn log_entry(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, entry)): Path<(String, String)>,
) -> Result<Json<LogEntry>, ApiError> {
    let people = People::load(&state).await?;
    if let Some((_, replaced)) = replaced_now(&state, &access.workspace, &entry).await? {
        return Ok(Json(saved_entry(&replaced, &people)));
    }
    let (repo, commit) = commit_now(&state, &access.workspace, &entry).await?;
    let (_, head) = main_now(&state, &access.workspace).await?;
    let (details, aside, heads) = repo
        .read_history(move |r, _| {
            let details = ops::commit_details(r, commit)?;
            let aside = !in_history(r, head, commit);
            Ok((details, aside, ops::other_branches(r)?))
        })
        .await?;
    let labels = Labels { people, heads };
    Ok(Json(commit_entry(details, &labels, None, aside)))
}
