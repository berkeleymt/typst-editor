//! Commits changed files that nobody has edited for a while, so that others see
//! the work without anyone having to think of committing. A file with a conflict
//! or that doesn't compile waits.

use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use git2::Oid;
use sqlx::PgPool;
use time::OffsetDateTime;
use tokio::{
    task::JoinHandle,
    time::{Instant, MissedTickBehavior},
};
use uuid::Uuid;

use super::{
    ApiError,
    check::{self, Found},
    commit::{self, For, is_refused},
    drafts::drafted,
};
use crate::{
    AppState,
    collab::Collab,
    db::{self, WorkspaceRepo},
    git::{RepoHandle, ops},
    sync,
};

/// The idle files of each session, with its open commit, that couldn't be
/// committed: trying again is no use until something changed.
type Waiting = Arc<Mutex<HashMap<Uuid, (Oid, BTreeSet<Uuid>)>>>;

/// Goes on for as long as the server runs.
pub async fn commit_idle_files(state: AppState) {
    let waiting = Waiting::default();
    let mut running: HashMap<Uuid, JoinHandle<()>> = HashMap::new();
    // After a restart, browsers first say again which files they keep.
    let start = Instant::now() + state.config.reconnect_time();
    let mut tick = tokio::time::interval_at(start, state.config.sync_interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let workspaces = match db::workspaces_being_edited(&state.db).await {
            Ok(workspaces) => workspaces,
            Err(e) => {
                tracing::warn!("listing workspaces with idle files: {e:#}");
                continue;
            }
        };
        // Each on its own, so that a slow one holds up no other.
        running.retain(|_, task| !task.is_finished());
        for workspace in workspaces {
            if running.contains_key(&workspace.id) {
                continue;
            }
            let (id, state, waiting) = (workspace.id, state.clone(), waiting.clone());
            let task = tokio::spawn(async move {
                if let Err(e) = in_workspace(&state, &workspace, &waiting).await {
                    tracing::warn!(repo = %workspace.repo, "looking for idle files: {e:#}");
                }
            });
            running.insert(id, task);
        }
    }
}

async fn in_workspace(
    state: &AppState,
    workspace: &WorkspaceRepo,
    waiting: &Waiting,
) -> anyhow::Result<()> {
    for session in db::sessions(&state.db, workspace.id).await? {
        let idle = idle_files(
            &state.db,
            &state.collab,
            session.id,
            state.config.idle_commit,
        )
        .await?;
        let now = (session.open_commit.0, idle);
        if now.1.is_empty() || waiting.lock().unwrap().get(&session.id) == Some(&now) {
            continue;
        }
        let repo = state.repos.get(workspace.id, &workspace.repo).await?;
        let (open, idle) = now.clone();
        match commit(state, workspace, &repo, session.id, open, idle).await {
            Ok(true) => sync::workspace_soon(state, workspace.clone()),
            Ok(false) => {
                waiting.lock().unwrap().insert(session.id, now);
            }
            // Someone is at it again, or changed what is there.
            Err(ApiError::BadRequest(_)) => {}
            Err(ApiError::Internal(e)) => {
                tracing::warn!(session = %session.id, "committing idle files: {e:#}");
                if is_refused(&e) {
                    waiting.lock().unwrap().insert(session.id, now);
                }
            }
            Err(_) => tracing::warn!(session = %session.id, "couldn't commit idle files"),
        }
    }
    Ok(())
}

/// The changed files that nobody has edited for this long, nor keeps from being committed.
pub(super) async fn idle_files(
    db: &PgPool,
    collab: &Collab,
    session: Uuid,
    time: Duration,
) -> anyhow::Result<BTreeSet<Uuid>> {
    let idle = db::idle_files(db, session, OffsetDateTime::now_utc() - time).await?;
    Ok(&idle - &collab.kept(session))
}

/// Commits those of the `idle` files that are ready. Answers with whether there were any.
async fn commit(
    state: &AppState,
    workspace: &WorkspaceRepo,
    repo: &RepoHandle,
    session: Uuid,
    open: Oid,
    idle: BTreeSet<Uuid>,
) -> Result<bool, ApiError> {
    let clear = repo.run(move |r| without_conflicts(r, open, idle)).await?;
    let mut files = clear.clone();
    let mut breaking = BTreeSet::new();
    let branch = &workspace.default_branch;
    loop {
        if files.is_empty() {
            return Ok(false);
        }
        let found = check::find(state, repo, branch, session, open, files.clone(), true).await?;
        if found.checked.broken.is_empty() {
            break;
        }
        match to_blame(&found) {
            Blame::Broken(ids) => files.retain(|id| !ids.contains(id)),
            // What was left out before may have been broken only by these.
            Blame::Breaking(ids) => {
                breaking.extend(ids);
                files = &clear - &breaking;
            }
        }
        files = repo.run(move |r| with_all_needed(r, open, files)).await?;
    }

    let message = match drafted(state, workspace.id, repo, session, &files).await? {
        Some(text) => text,
        None => {
            let files = files.clone();
            repo.run(move |r| plain_message(r, open, &files)).await?
        }
    };
    let idle = For::Idle(files, state.config.idle_commit);
    let made = commit::make(state, repo, session, branch, message, idle).await?;
    // A conflict can have come with what was just fetched.
    Ok(made.is_ok_and(|commit| commit.is_some()))
}

/// Those of `files` that can be committed as far as conflicts go.
fn without_conflicts(
    r: &git2::Repository,
    open: Oid,
    files: BTreeSet<Uuid>,
) -> anyhow::Result<BTreeSet<Uuid>> {
    let open = ops::Open::read(r, open)?;
    let mut clear = BTreeSet::new();
    for id in files {
        if ops::Split::new(r, open, Some(&BTreeSet::from([id])))?.is_ok() {
            clear.insert(id);
        }
    }
    with_all_needed(r, open.id, clear)
}

/// Those of `files` that need no others to be committed along with them.
fn with_all_needed(
    r: &git2::Repository,
    open: Oid,
    mut files: BTreeSet<Uuid>,
) -> anyhow::Result<BTreeSet<Uuid>> {
    let changes = ops::Uncommitted::read(r, ops::Open::read(r, open)?)?;
    let all = files.clone();
    files.retain(|id| changes.with_needed(BTreeSet::from([*id])).is_subset(&all));
    Ok(files)
}

/// The files to leave out because of what was found broken.
enum Blame {
    /// They are broken themselves, and not by using another such file, which may
    /// be the only one at fault.
    Broken(BTreeSet<Uuid>),
    /// None is broken itself, but something broken uses these.
    Breaking(BTreeSet<Uuid>),
}

fn to_blame(found: &Found) -> Blame {
    let broken: BTreeSet<&String> = found.checked.broken.iter().map(|d| &d.path).collect();
    let is_broken = |names: &[String]| names.iter().any(|name| broken.contains(name));
    let reaches = |from: &[String], to: &dyn Fn(&String) -> bool| {
        ops::reached(&found.uses, from).iter().any(to)
    };
    let (own, others): (Vec<_>, Vec<_>) =
        found.files.iter().partition(|(_, names)| is_broken(names));
    let first = own.iter().filter(|(id, names)| {
        let mut rest = own.iter().filter(|(other, _)| other != id);
        !rest.any(|(_, other)| reaches(other, &|path| names.contains(path)))
    });
    let first: BTreeSet<Uuid> = first.map(|(id, _)| **id).collect();
    if !first.is_empty() {
        return Blame::Broken(first);
    }
    // Files that use each other.
    if !own.is_empty() {
        return Blame::Broken(own.into_iter().map(|(id, _)| *id).collect());
    }
    let users = others
        .iter()
        .filter(|(_, names)| reaches(names, &|path| broken.contains(path)));
    let used: BTreeSet<Uuid> = users.map(|(id, _)| **id).collect();
    if used.is_empty() {
        return Blame::Breaking(found.files.keys().copied().collect());
    }
    Blame::Breaking(used)
}

/// What a commit of these files says without a draft.
fn plain_message(
    r: &git2::Repository,
    open: Oid,
    files: &BTreeSet<Uuid>,
) -> anyhow::Result<String> {
    let changes = ops::Uncommitted::read(r, ops::Open::read(r, open)?)?.list();
    let mut chosen = changes
        .iter()
        .filter(|f| f.id.is_some_and(|id| files.contains(&id)));
    Ok(match (chosen.next(), chosen.next()) {
        (Some(only), None) => {
            let verb = match only.file.kind {
                ops::ChangeKind::Added => "Add",
                ops::ChangeKind::Deleted => "Delete",
                ops::ChangeKind::Modified => "Edit",
                ops::ChangeKind::Renamed { .. } => "Rename",
            };
            format!("{verb} {}", only.file.path)
        }
        _ => format!("Edit {} files", files.len()),
    })
}
