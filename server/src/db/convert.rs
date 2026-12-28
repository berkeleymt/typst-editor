//! What moved from Postgres to git: sessions from before migration 12 get their
//! open commits, and the versions saved before migration 15 and
//! conflicts settled before migration 17 become commits. Before migration 19, live
//! documents are brought in line with git, and after migration 20 the files of
//! open commits get ids. After migration 21 they get the sides that wait.

use anyhow::{Context, Result};
use git2::{Oid, Repository};
use sqlx::{Connection, PgConnection};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::{
    collab::text,
    git::{Repos, ops},
    open_commit,
};

/// The last migration before sessions had an open commit.
const BEFORE_OPEN_COMMITS: i64 = 11;
/// The last migration before replaced versions were commits.
const BEFORE_REPLACED: i64 = 14;
/// The last migration before our sides of settled conflicts were commits.
const BEFORE_SETTLED: i64 = 16;
/// The last migration before a document without updates always read the same as its file.
const BEFORE_DOCUMENTS: i64 = 18;

/// Runs all schema migrations, interleaving the git conversions that older
/// databases need before the migrations that drop their source tables.
pub(super) async fn migrate(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let migrator = sqlx::migrate!();
    migrator.run_to(BEFORE_OPEN_COMMITS, &mut *conn).await?;
    if !is_past(conn, BEFORE_OPEN_COMMITS).await? {
        make_open_commits(conn, repos).await?;
    }
    migrator.run_to(BEFORE_REPLACED, &mut *conn).await?;
    if !is_past(conn, BEFORE_REPLACED).await? {
        keep_saved_versions(conn, repos).await?;
    }
    migrator.run_to(BEFORE_SETTLED, &mut *conn).await?;
    if !is_past(conn, BEFORE_SETTLED).await? {
        keep_settled_conflicts(conn, repos).await?;
    }
    migrator.run_to(BEFORE_DOCUMENTS, &mut *conn).await?;
    if !is_past(conn, BEFORE_DOCUMENTS).await? {
        bring_documents_in_line(conn, repos).await?;
    }
    migrator.run(&mut *conn).await?;
    give_files_ids(conn, repos).await?;
    list_settled_sides(conn, repos).await
}

/// Whether the tables have had a migration later than this one.
async fn is_past(conn: &mut PgConnection, migration: i64) -> Result<bool> {
    let is_past = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version > $1 AND success)",
    );
    Ok(is_past.bind(migration).fetch_one(conn).await?)
}

#[derive(sqlx::FromRow)]
struct Session {
    id: Uuid,
    workspace_id: Uuid,
    branch: String,
    base_commit: String,
}

/// Makes the commits and lists them in the temporary table `converted_sessions`,
/// which migration 12 reads on the same connection. The sessions themselves
/// stay as they are, so if one can't be converted, nothing has changed.
async fn make_open_commits(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    sqlx::query(
        "CREATE TEMPORARY TABLE converted_sessions (
             session_id   uuid PRIMARY KEY,
             workspace_id uuid NOT NULL,
             open_commit  text NOT NULL
         )",
    )
    .execute(&mut *conn)
    .await?;

    let sessions: Vec<Session> = sqlx::query_as(
        "SELECT id, workspace_id, branch, base_commit FROM edit_sessions WHERE status = 'open'",
    )
    .fetch_all(&mut *conn)
    .await?;
    for session in sessions {
        let (id, workspace) = (session.id, session.workspace_id);
        make(conn, repos, id, workspace, move |r| {
            ops::from_autosaves(r, &session.branch, Oid::from_str(&session.base_commit)?)
        })
        .await
        .with_context(|| format!("session {id} of workspace {workspace} has no open commit"))?;
    }

    let only_closed: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT w.id, w.repo, w.default_branch FROM workspaces w
         WHERE NOT EXISTS (
                 SELECT 1 FROM edit_sessions s WHERE s.workspace_id = w.id AND s.status = 'open')
           AND EXISTS (
                 SELECT 1 FROM edit_sessions s JOIN saved_versions v ON v.session_id = s.id
                 WHERE s.workspace_id = w.id)",
    )
    .fetch_all(&mut *conn)
    .await?;
    for (workspace, repo, branch) in only_closed {
        let made = async {
            fetch_if_gone(repos, workspace, &repo, &branch).await?;
            make(conn, repos, Uuid::new_v4(), workspace, move |r| {
                ops::Open::new(r, ops::branch_head(r, &branch)?)
            })
            .await
        };
        made.await.with_context(|| {
            format!("workspace {workspace} has no session for its saved versions")
        })?;
    }
    Ok(())
}

/// Gets the default branch from the remote if the clone was lost: with nothing
/// uncommitted, all of it is there.
async fn fetch_if_gone(repos: &Repos, workspace: Uuid, repo: &str, branch: &str) -> Result<()> {
    let repo = repos.get(workspace, repo).await?;
    let name = branch.to_owned();
    if repo
        .run(move |r| Ok(ops::branch_head(r, &name).is_ok()))
        .await?
    {
        return Ok(());
    }
    let (name, token) = (branch.to_owned(), repo.token().await?);
    repo.run_remote(move |r| ops::fetch(r, &name, &token))
        .await?;
    Ok(())
}

async fn make(
    conn: &mut PgConnection,
    repos: &Repos,
    session: Uuid,
    workspace: Uuid,
    open: impl FnOnce(&Repository) -> Result<ops::Open> + Send + 'static,
) -> Result<()> {
    let path = repos.path(workspace);
    let made = tokio::task::spawn_blocking(move || {
        let repo = Repository::open_bare(path)?;
        let open = open(&repo)?;
        ops::keep_open(&repo, session, open.id)?;
        anyhow::Ok(open.id)
    });
    sqlx::query("INSERT INTO converted_sessions VALUES ($1, $2, $3)")
        .bind(session)
        .bind(workspace)
        .bind(made.await??.to_string())
        .execute(conn)
        .await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct SavedVersion {
    session_id: Uuid,
    workspace_id: Uuid,
    repo: String,
    path: String,
    content: Vec<u8>,
    replaced_by: String,
    name: String,
    email: String,
    created_at: OffsetDateTime,
}

/// Makes a commit of each saved version, as migration 15 drops their table. The
/// same version always gives the same commit, so starting over is fine. It
/// needs nothing that is in the clone already, so one that was lost, with the
/// session's changes in it, doesn't take these along.
async fn keep_saved_versions(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM saved_versions")
        .fetch_all(&mut *conn)
        .await?;
    for id in ids {
        let saved: SavedVersion = sqlx::query_as(
            "SELECT v.session_id, s.workspace_id, w.repo, v.path, v.content, v.replaced_by, u.name,
                    coalesce(u.email, u.id || '@users.noreply.id.berkeley.mt') AS email,
                    v.created_at
             FROM saved_versions v
             JOIN edit_sessions s ON s.id = v.session_id
             JOIN workspaces w ON w.id = s.workspace_id
             JOIN users u ON u.id = v.replaced_by
             WHERE v.id = $1",
        )
        .bind(id)
        .fetch_one(&mut *conn)
        .await?;
        let repo = repos.get(saved.workspace_id, &saved.repo).await?;
        let made = repo.run(move |r| {
            let version = ops::SavedVersion {
                id,
                path: saved.path,
                content: saved.content,
            };
            let by = ops::By {
                author: &ops::Author::new(&saved.name, &saved.email),
                user: &saved.replaced_by,
            };
            let at = git2::Time::new(saved.created_at.unix_timestamp(), 0);
            ops::keep_saved_version(r, saved.session_id, version, by, at)
        });
        made.await
            .with_context(|| format!("saved version {id} can't be made a commit"))?;
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
struct SettledConflict {
    session_id: Uuid,
    workspace_id: Uuid,
    repo: String,
    open_commit: String,
    path: String,
    ours: Option<Vec<u8>>,
    ours_mode: i32,
    main_commit: Option<String>,
    main_path: Option<String>,
    edited_by: Vec<String>,
    settled_by: String,
    name: String,
    email: String,
    settled_at: OffsetDateTime,
}

/// Makes a commit of our side of each settled conflict that is still to be
/// committed, as migration 17 drops their table. Like `keep_saved_versions`,
/// it can start over.
async fn keep_settled_conflicts(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let all: Vec<SettledConflict> = sqlx::query_as(
        "SELECT c.session_id, s.workspace_id, w.repo, s.open_commit, c.path, c.ours, c.ours_mode,
                c.main_commit, c.main_path, c.edited_by, c.settled_by, u.name,
                coalesce(u.email, u.id || '@users.noreply.id.berkeley.mt') AS email,
                c.settled_at
         FROM settled_conflicts c
         JOIN edit_sessions s ON s.id = c.session_id
         JOIN workspaces w ON w.id = s.workspace_id
         JOIN users u ON u.id = c.settled_by",
    )
    .fetch_all(&mut *conn)
    .await?;
    for settled in all {
        let context = format!("the conflict settled in {}", settled.path);
        let repo = repos.get(settled.workspace_id, &settled.repo).await?;
        let made = repo.run(move |repo| {
            let open = Oid::from_str(&settled.open_commit)?;
            let main = settled.main_commit.as_deref().map(Oid::from_str);
            let main = main.transpose()?;
            // It only counts for a commit on top of this one, and what was
            // replaced is a saved version as well.
            let is_lost = |commit: Oid| repo.find_commit(commit).is_err();
            if is_lost(open) || main.is_some_and(is_lost) {
                tracing::warn!("the commits of {} are gone", settled.path);
                return Ok(());
            }
            let open = ops::Open::read_old(repo, open)?;
            let main = main.unwrap_or(open.main);
            let files = match settled.ours {
                Some(content) => {
                    let file = (repo.blob(&content)?, settled.ours_mode);
                    vec![(settled.path.clone(), file)]
                }
                // No file, but it can be a folder the session kept.
                None if ops::file_entry(repo, open.id, &settled.path)?.is_none() => {
                    ops::files_at(repo, open.id, &settled.path)?
                }
                None => Vec::new(),
            };
            let side = ops::OurSide {
                main,
                path: settled.path,
                main_path: settled.main_path,
                files,
                edited_by: settled.edited_by,
            };
            let by = ops::By {
                author: &ops::Author::new(&settled.name, &settled.email),
                user: &settled.settled_by,
            };
            let at = git2::Time::new(settled.settled_at.unix_timestamp(), 0);
            ops::keep_settled(repo, settled.session_id, side, &[], by, Some(at))?;
            Ok(())
        });
        made.await
            .with_context(|| format!("{context} can't be made a commit"))?;
    }
    Ok(())
}

/// Makes each live document without updates read like its file in the open
/// commit, and deletes those of files that aren't there or aren't text.
async fn bring_documents_in_line(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let all: Vec<(Uuid, String, Uuid, String)> = sqlx::query_as(
        "SELECT d.doc_id, d.path, s.workspace_id, s.open_commit
         FROM live_docs d JOIN edit_sessions s ON s.id = d.session_id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for (id, path, workspace, open) in all {
        let (repo, name) = (repos.path(workspace), path.clone());
        let text = tokio::task::spawn_blocking(move || {
            open_commit::text_file(&Repository::open_bare(repo)?, Oid::from_str(&open)?, &name)
        });
        let text = match text.await? {
            Ok(Some(text)) => text,
            Ok(None) => {
                sqlx::query("DELETE FROM live_docs WHERE doc_id = $1")
                    .bind(id)
                    .execute(&mut *conn)
                    .await?;
                continue;
            }
            // What is wrong with one repository must not keep the others from starting. A
            // document without updates may be older than its file, or all that is left of
            // it. So it is set aside, for someone to recover, and the file gets a new one.
            Err(e) => {
                tracing::error!(%workspace, path, "reading a live document's file: {e:#}");
                sqlx::query("CREATE TABLE IF NOT EXISTS unread_documents (LIKE live_docs)")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query(
                    "WITH unread AS (
                         DELETE FROM live_docs d WHERE doc_id = $1
                         AND NOT EXISTS (SELECT FROM live_doc_updates u WHERE u.doc_id = d.doc_id)
                         RETURNING *
                     )
                     INSERT INTO unread_documents SELECT * FROM unread",
                )
                .bind(id)
                .execute(&mut *conn)
                .await?;
                continue;
            }
        };
        // One with updates has edits that git lacks, which are saved next.
        let snapshot: Option<Vec<u8>> = sqlx::query_scalar(
            "SELECT snapshot FROM live_docs d WHERE doc_id = $1
             AND NOT EXISTS (SELECT FROM live_doc_updates u WHERE u.doc_id = d.doc_id)",
        )
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some(snapshot) = snapshot else { continue };
        let doc = text::read(&snapshot, &[])?;
        if text::set_text(&doc, &text)?.is_some() {
            sqlx::query("UPDATE live_docs SET snapshot = $2 WHERE doc_id = $1")
                .bind(id)
                .bind(text::whole(&doc))
                .execute(&mut *conn)
                .await?;
        }
    }
    Ok(())
}

/// Makes each open commit that has none again with ids for its files, those of the
/// documents that they have. One that fails stays as it was until the next start.
async fn give_files_ids(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let sessions: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT s.id, s.workspace_id, s.open_commit
         FROM edit_sessions s JOIN sessions_without_ids w ON w.session_id = s.id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for (session, workspace, open) in sessions {
        let documents: Vec<(Uuid, String)> =
            sqlx::query_as("SELECT document_id, path FROM document_paths WHERE session_id = $1")
                .bind(session)
                .fetch_all(&mut *conn)
                .await?;
        let path = repos.path(workspace);
        let made = tokio::task::spawn_blocking(move || {
            let repo = Repository::open_bare(path)?;
            let open = ops::Open::read_old(&repo, Oid::from_str(&open)?)?;
            let open = open.with_ids(&repo, &documents)?;
            ops::keep_open(&repo, session, open.id)?;
            anyhow::Ok((open.id, open.file_ids(&repo)?))
        });
        // What is wrong with one repository must not keep the others from starting.
        let (open, files) = match made.await? {
            Ok(made) => made,
            Err(e) => {
                tracing::error!(%session, %workspace, "giving the files ids: {e:#}");
                continue;
            }
        };
        let names = files
            .iter()
            .flat_map(|(id, n)| n.all().map(move |path| (path, id)));
        let (paths, ids): (Vec<&str>, Vec<Uuid>) = names.unzip();
        let mut tx = conn.begin().await?;
        sqlx::query("UPDATE edit_sessions SET open_commit = $2 WHERE id = $1")
            .bind(session)
            .bind(open.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM documents WHERE session_id = $1 AND id <> ALL($2)")
            .bind(session)
            .bind(&ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO open_commit_authors
             SELECT DISTINCT a.session_id, f.id, a.user_id
             FROM author_paths a
             JOIN unnest($2::text[], $3::uuid[]) AS f (path, id) USING (path)
             WHERE a.session_id = $1",
        )
        .bind(session)
        .bind(&paths)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
        // What was set aside for it goes too.
        sqlx::query("DELETE FROM sessions_without_ids WHERE session_id = $1")
            .bind(session)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
    Ok(())
}

/// Makes the open commits say which of our sides of settled conflicts wait for a
/// commit. One that fails stays as it was until the next start.
async fn list_settled_sides(conn: &mut PgConnection, repos: &Repos) -> Result<()> {
    let sessions: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT s.id, s.workspace_id, s.open_commit
         FROM edit_sessions s JOIN sessions_without_settled w ON w.session_id = s.id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for (session, workspace, open) in sessions {
        let path = repos.path(workspace);
        let made = tokio::task::spawn_blocking(move || {
            let repo = Repository::open_bare(path)?;
            let open = ops::Open::read(&repo, Oid::from_str(&open)?)?;
            let open = open.with_settled_before(&repo, session)?;
            ops::keep_open(&repo, session, open.id)?;
            anyhow::Ok(open.id)
        });
        // What is wrong with one repository must not keep the others from starting.
        let open = match made.await? {
            Ok(open) => open,
            Err(e) => {
                tracing::error!(%session, %workspace, "listing settled conflicts: {e:#}");
                continue;
            }
        };
        let mut tx = conn.begin().await?;
        sqlx::query("UPDATE edit_sessions SET open_commit = $2 WHERE id = $1")
            .bind(session)
            .bind(open.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM sessions_without_settled WHERE session_id = $1")
            .bind(session)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
    Ok(())
}
