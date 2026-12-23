//! The workspace's history: what was committed, and what was kept when something
//! replaced it.

use std::collections::{BTreeSet, HashMap, HashSet};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::get,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    ApiError,
    browse::{commit_now, main_fetched, main_now},
    clean_path, email_or_placeholder,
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
        .route("/api/w/{workspace}/saved/{version}", get(saved_version))
}

/// Who did something in the workspace's history. `id` is set when the name
/// in git belongs to someone who has signed in here.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct LogAuthor {
    id: Option<String>,
    name: String,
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
        files: Vec<ChangedFile>,
        /// What the file asked about was called in it, or what it was moved
        /// away from; `null` when not asking about one.
        path: Option<String>,
        /// How many lines it added to and removed from each text file, by path.
        lines: ops::LineCounts,
        resolved: Option<Box<ops::ResolvedConflict>>,
        /// The other branches whose newest commit this is.
        branches: Vec<String>,
        /// Whether it is only on other branches, not on the default one.
        aside: bool,
    },
    /// A file's content kept from just before a restore, a discard or the
    /// settling of a conflict replaced it. Read it at `saved/{id}`.
    Saved {
        id: Uuid,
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
    fn time(&self) -> i64 {
        match self {
            LogEntry::Commit { time, .. } | LogEntry::Saved { time, .. } => *time,
        }
    }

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
            } => (id.clone(), message, author, files, branches.as_slice()),
            LogEntry::Saved {
                id,
                summary,
                author,
                files,
                ..
            } => (id.to_string(), summary, author, files, &[][..]),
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
    /// Every name the file asked about has had; empty when not asking about one.
    names: Vec<String>,
    /// The `offset` of the next page; `null` if this was the last.
    #[ts(type = "number | null")]
    next: Option<usize>,
}

#[derive(Deserialize)]
struct LogQuery {
    /// Only what touched this file, followed back through renames.
    path: Option<String>,
    /// Only what touched something in this folder.
    folder: Option<String>,
    /// Only what this person did, by their id.
    person: Option<String>,
    /// Only what the author with this name did, for people who commit from outside.
    author: Option<String>,
    /// Only entries with each of these words in the description, the author's
    /// name, a changed file's path or the start of the id.
    q: Option<String>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

/// How many commits back the history looks.
const LOG_DEPTH: usize = 5000;

fn commit_entry(commit: ops::LogCommit, ids: &HashMap<String, String>) -> LogEntry {
    LogEntry::Commit {
        author: LogAuthor {
            id: ids.get(&commit.email.to_lowercase()).cloned(),
            name: commit.author,
        },
        id: commit.commit,
        parent: commit.parent,
        joins: None,
        time: commit.time,
        summary: commit.summary,
        message: commit.message,
        files: commit.files,
        path: commit.path,
        lines: ops::LineCounts::new(),
        resolved: commit.resolved.map(Box::new),
        branches: Vec::new(),
        aside: false,
    }
}

fn saved_entry(saved: db::SavedEntry) -> LogEntry {
    LogEntry::Saved {
        id: saved.id,
        time: saved.created_at.unix_timestamp(),
        summary: format!("Saved copy of {}", saved.path),
        files: vec![ChangedFile {
            path: saved.path,
            kind: ops::ChangeKind::Modified,
        }],
        author: LogAuthor {
            id: Some(saved.user_id),
            name: saved.user_name,
        },
        session: saved.session_id,
    }
}

/// The email addresses each person commits under here, to their id.
async fn author_ids(state: &AppState) -> Result<HashMap<String, String>, ApiError> {
    let mut ids = HashMap::new();
    for (id, _, email) in db::people(&state.db).await? {
        ids.insert(email_or_placeholder(&id, None).to_lowercase(), id.clone());
        if let Some(email) = email {
            ids.insert(email.to_lowercase(), id);
        }
    }
    Ok(ids)
}

/// Everything that happened in the workspace, newest first, in pages: the
/// branches' commits (only the default one's when filtered) and the saved versions of every session.
async fn log(
    State(state): State<AppState>,
    access: Access<Read>,
    Query(query): Query<LogQuery>,
) -> Result<Json<LogPage>, ApiError> {
    let path = query.path.as_deref().map(clean_path).transpose()?;
    let folder = query.folder.as_deref().map(clean_path).transpose()?;
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let ids = author_ids(&state).await?;
    let emails = query.person.as_ref().map(|person| {
        ids.iter()
            .filter(|(_, id)| *id == person)
            .map(|(email, _)| email.clone())
            .collect::<Vec<_>>()
    });

    let filter = ops::LogFilter {
        path: path.clone(),
        folder: folder.clone(),
        emails,
        author: query.author.clone(),
    };
    // A filter is for the files and people of the default branch.
    let has_branches =
        path.is_none() && folder.is_none() && query.person.is_none() && query.author.is_none();
    // Later pages carry on from what the first one found.
    let (repo, head) = if query.offset == 0 {
        main_fetched(&state, &access.workspace).await?
    } else {
        main_now(&state, &access.workspace).await?
    };
    let (commits, names, asides, heads) = repo
        .read_history(move |r, changes| {
            let (commits, names) = ops::log(r, changes, head, &filter, LOG_DEPTH)?;
            if !has_branches {
                return Ok((commits, names, Vec::new(), Vec::new()));
            }
            let logs = ops::branch_logs(r, changes, head, LOG_DEPTH)?;
            let listed: HashSet<&str> = commits
                .iter()
                .chain(logs.iter().flatten())
                .map(|c| c.commit.as_str())
                .collect();
            let joins = logs.iter().map(|log| {
                let first = log.last().and_then(|first| first.parent.as_deref());
                first
                    .map(|from| ops::first_listed(r, from, &listed))
                    .transpose()
                    .map(Option::flatten)
            });
            let joins = joins.collect::<Result<Vec<_>, _>>()?;
            let asides: Vec<_> = logs.into_iter().zip(joins).collect();
            Ok((commits, names, asides, ops::other_branches(r)?))
        })
        .await?;
    let saved = db::workspace_saved_versions(
        &state.db,
        access.workspace.id,
        path.is_some().then_some(names.as_slice()),
        folder.as_deref(),
        query.person.as_deref(),
        query.author.as_deref(),
    )
    .await?;

    // Each with the time it is sorted by. Commits stay in the branch's order: one
    // made by a computer whose clock is behind counts as made with the one before.
    let mut entries: Vec<(i64, LogEntry)> = Vec::new();
    let mut at = i64::MIN;
    for commit in commits.into_iter().rev() {
        at = at.max(commit.time);
        entries.push((at, commit_entry(commit, &ids)));
    }
    entries.reverse();
    // A branch's commits count as made after the one it starts from, and go before it.
    for (aside, from) in asides {
        let mut at = entries
            .iter()
            .find(|(_, entry)| matches!(entry, LogEntry::Commit { id, .. } if Some(id) == from.as_ref()))
            .map_or(i64::MIN, |(at, _)| *at);
        let mut own: Vec<(i64, LogEntry)> = Vec::new();
        for commit in aside.into_iter().rev() {
            at = at.max(commit.time);
            let mut entry = commit_entry(commit, &ids);
            if let LogEntry::Commit {
                parent,
                joins,
                aside,
                ..
            } = &mut entry
            {
                *aside = true;
                if own.is_empty() && from != *parent {
                    *joins = from.clone();
                }
            }
            own.push((at, entry));
        }
        own.reverse();
        entries.splice(0..0, own);
    }
    for (_, entry) in &mut entries {
        if let LogEntry::Commit { id, branches, .. } = entry {
            let here = heads.iter().filter(|(_, head)| head.to_string() == *id);
            branches.extend(here.map(|(name, _)| name.clone()));
        }
    }
    entries.extend(saved.into_iter().map(|version| {
        let entry = saved_entry(version);
        (entry.time(), entry)
    }));
    // Stable, so commits made in the same second stay in the branch's order.
    entries.sort_by_key(|(at, _)| std::cmp::Reverse(*at));

    let words: Vec<String> = query
        .q
        .iter()
        .flat_map(|q| q.split_whitespace())
        .map(str::to_lowercase)
        .collect();
    entries.retain(|(_, entry)| entry.matches(&words));

    let total = entries.len();
    let mut entries: Vec<LogEntry> = entries
        .into_iter()
        .skip(query.offset)
        .take(limit)
        .map(|(_, entry)| entry)
        .collect();
    // Only for the page: it reads the content of every file they changed.
    let entries = repo
        .read_history(move |r, changes| {
            for entry in &mut entries {
                if let LogEntry::Commit { id, lines, .. } = entry {
                    *lines = changes.lines_of(r, git2::Oid::from_str(id)?)?;
                }
            }
            Ok(entries)
        })
        .await?;
    let end = query.offset + entries.len();
    Ok(Json(LogPage {
        entries,
        names,
        next: (end < total).then_some(end),
    }))
}

/// Everyone the workspace's history can be filtered by: once each, by name.
async fn log_people(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<Vec<LogAuthor>>, ApiError> {
    let ids = author_ids(&state).await?;
    let (repo, head) = main_now(&state, &access.workspace).await?;
    let authors = repo
        .read_history(move |r, _| ops::authors(r, head, LOG_DEPTH))
        .await?;
    let replacers = db::workspace_replacers(&state.db, access.workspace.id).await?;

    let committed = authors.into_iter().map(|(name, email)| LogAuthor {
        id: ids.get(&email.to_lowercase()).cloned(),
        name,
    });
    let replaced = replacers
        .into_iter()
        .map(|(id, name)| LogAuthor { id: Some(id), name });
    let mut seen = HashSet::new();
    let mut people: Vec<LogAuthor> = committed
        .chain(replaced)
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
    let mut paths = repo
        .read_history(move |r, changes| ops::paths(r, changes, head, LOG_DEPTH))
        .await?;
    paths.extend(db::workspace_saved_paths(&state.db, access.workspace.id).await?);
    Ok(Json(paths))
}

/// One entry of the workspace's history, by its commit's or saved version's id.
async fn log_entry(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, entry)): Path<(String, String)>,
) -> Result<Json<LogEntry>, ApiError> {
    if let Ok(version) = Uuid::try_parse(&entry) {
        let saved = db::workspace_saved_version(&state.db, access.workspace.id, version).await?;
        // The first 32 characters of a commit's id look like a version's too.
        if let Some(saved) = saved {
            return Ok(Json(saved_entry(saved)));
        }
    }
    let (repo, commit) = commit_now(&state, &access.workspace, &entry).await?;
    let (_, head) = main_now(&state, &access.workspace).await?;
    let (details, is_aside, names, counts) = repo
        .read_history(move |r, changes| {
            let is_aside = commit != head && !r.graph_descendant_of(head, commit)?;
            let heads = ops::other_branches(r)?.into_iter();
            let names = heads.filter(|(_, at)| *at == commit).map(|(name, _)| name);
            let counts = changes.lines_of(r, commit)?;
            let details = ops::commit_details(r, commit)?;
            Ok((details, is_aside, names.collect(), counts))
        })
        .await?;
    let mut entry = commit_entry(details, &author_ids(&state).await?);
    if let LogEntry::Commit {
        aside,
        branches,
        lines,
        ..
    } = &mut entry
    {
        *lines = counts;
        *aside = is_aside;
        *branches = names;
    }
    Ok(Json(entry))
}

/// A saved version's content, from any session the workspace has had.
async fn saved_version(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, version)): Path<(String, Uuid)>,
) -> Result<Vec<u8>, ApiError> {
    db::saved_version_content(&state.db, access.workspace.id, version)
        .await?
        .ok_or(ApiError::NotFound)
}
