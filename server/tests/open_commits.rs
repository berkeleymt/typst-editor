//! A session's uncommitted changes are a commit that is still open.

mod support;

use std::{collections::HashMap, path::PathBuf, process::Command};

use git2::{Oid, Repository, Signature, build::RepoBuilder};
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use support::{App, Remote, STAFF, browser};
use uuid::Uuid;
use yrs::{Doc, ReadTxn, StateVector, Text, Transact};

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n"), ("notes.typ", "Notes.\n")];

async fn connect(app: &App) -> PgConnection {
    PgConnection::connect(&app.db).await.unwrap()
}

/// The refs that sessions have or had, with what they point at.
fn refs(repo: &Repository) -> HashMap<String, Oid> {
    let all = ["open", "sessions"].map(|kind| format!("refs/editor/{kind}/*"));
    let all = all
        .iter()
        .flat_map(|glob| repo.references_glob(glob).unwrap());
    let refs = all.map(|r| r.unwrap());
    refs.map(|r| (r.name().unwrap().to_owned(), r.target().unwrap()))
        .collect()
}

/// The repository's clone and the session's open commit, once it has the one
/// ref that keeps it and the shape it always has.
async fn open_commit(app: &App, session: Uuid) -> (Repository, Oid) {
    let (workspace, open): (Uuid, String) =
        sqlx::query_as("SELECT workspace_id, open_commit FROM edit_sessions WHERE id = $1")
            .bind(session)
            .fetch_one(&mut connect(app).await)
            .await
            .unwrap();
    let repo = Repository::open_bare(clone_path(app, workspace)).unwrap();
    let open = Oid::from_str(&open).unwrap();
    let kept = format!("refs/editor/open/{session}/{open}");
    assert_eq!(refs(&repo), HashMap::from([(kept, open)]));
    {
        let commit = repo.find_commit(open).unwrap();
        // The second keeps which file is which, and the conflicts they had.
        assert_eq!(commit.parent_count(), 2);
        let files = commit.parent(1).unwrap();
        assert_eq!(files.summary().unwrap(), Some("Files"));
        let base = commit.parent(0).unwrap();
        assert_eq!(base.summary().unwrap(), Some("Session base"));
        assert_eq!(base.parent_count(), 1);
        assert_ne!(
            base.parent(0).unwrap().summary().unwrap(),
            Some("Session base")
        );
    }
    (repo, open)
}

fn clone_path(app: &App, workspace: Uuid) -> PathBuf {
    app.path().join(format!("data/repos/{workspace}.git"))
}

/// A workspace as the server left it before sessions had an open commit.
struct Old {
    name: String,
    id: Uuid,
    remote: Remote,
    clone: Repository,
}

/// A database from before sessions had an open commit, with nobody running yet.
async fn old_app() -> App {
    let app = App::stopped(&[]).await;
    let mut db = connect(&app).await;
    let migrator = sqlx::migrate!();
    migrator.run_to(11, &mut db).await.unwrap();
    sqlx::query("INSERT INTO users (id, name, groups) VALUES ('ada', 'Ada', '[]')")
        .execute(&mut db)
        .await
        .unwrap();
    app
}

impl Old {
    /// Leaves the session as the server that made its open commit did, with the
    /// tables as of this migration.
    async fn converted(&self, db: &mut PgConnection, session: Uuid, open: Oid, until: i64) {
        sqlx::query(
            "CREATE TEMPORARY TABLE converted_sessions
                 (session_id uuid, workspace_id uuid, open_commit text)",
        )
        .execute(&mut *db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO converted_sessions VALUES ($1, $2, $3)")
            .bind(session)
            .bind(self.id)
            .bind(open.to_string())
            .execute(&mut *db)
            .await
            .unwrap();
        sqlx::migrate!().run_to(until, &mut *db).await.unwrap();
    }

    async fn new(app: &App, name: &str) -> Self {
        let id = Uuid::new_v4();
        let remote = app.remote(&format!("bmt/{name}"), FILES);
        let url = app.path().join(format!("remotes/bmt/{name}"));
        let clone = RepoBuilder::new()
            .bare(true)
            .clone(url.to_str().unwrap(), &clone_path(app, id))
            .unwrap();
        let mut db = connect(app).await;
        sqlx::query("INSERT INTO workspaces (id, repo, default_branch) VALUES ($1, $2, 'main')")
            .bind(id)
            .bind(format!("bmt/{name}"))
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO workspace_roles (workspace_id, subject_type, subject, role)
             VALUES ($1, 'group', $2, 'edit')",
        )
        .bind(id)
        .bind(STAFF)
        .execute(&mut db)
        .await
        .unwrap();
        let name = name.to_owned();
        Self {
            name,
            id,
            remote,
            clone,
        }
    }

    /// A commit by the editor on `parent`, with these files on top of its own.
    fn commit(&self, parent: Oid, message: &str, files: &[(&str, &str)]) -> Oid {
        let parent = self.clone.find_commit(parent).unwrap();
        let mut update = git2::build::TreeUpdateBuilder::new();
        for (path, content) in files {
            let blob = self.clone.blob(content.as_bytes()).unwrap();
            update.upsert(*path, blob, git2::FileMode::Blob).unwrap();
        }
        let tree = update
            .create_updated(&self.clone, &parent.tree().unwrap())
            .unwrap();
        let tree = self.clone.find_tree(tree).unwrap();
        let sig = Signature::now("BMT Typst", "typst@berkeley.mt").unwrap();
        self.clone
            .commit(None, &sig, &sig, message, &tree, &[&parent])
            .unwrap()
    }

    async fn session(&self, app: &App, status: &str, base: Oid, tip: Oid) -> Uuid {
        let id = Uuid::new_v4();
        let branch = format!("refs/editor/sessions/{id}");
        self.clone.reference(&branch, tip, false, "").unwrap();
        sqlx::query(
            "INSERT INTO edit_sessions
                 (id, workspace_id, title, base_commit, branch, status, created_by)
             VALUES ($1, $2, 'Old', $3, $4, $5, 'ada')",
        )
        .bind(id)
        .bind(self.id)
        .bind(base.to_string())
        .bind(branch)
        .bind(status)
        .execute(&mut connect(app).await)
        .await
        .unwrap();
        id
    }

    async fn save(&self, app: &App, session: Uuid, content: &str) {
        sqlx::query(
            "INSERT INTO saved_versions (id, session_id, path, content, replaced_by, created_at)
             VALUES (gen_random_uuid(), $1, 'main.typ', $2, 'ada', to_timestamp(1700000000))",
        )
        .bind(session)
        .bind(content.as_bytes())
        .execute(&mut connect(app).await)
        .await
        .unwrap();
    }
}

/// Uncommitted changes from before are all still there, against what they were
/// counted against, and can be committed.
#[tokio::test]
async fn existing_sessions_keep_their_changes() {
    let mut app = old_app().await;

    let edited = Old::new(&app, "edited").await;
    let main = edited.remote.head();
    let one = edited.commit(main, "Autosave", &[("main.typ", "= On\n")]);
    let two = edited.commit(
        one,
        "Autosave",
        &[("main.typ", "= Mine\n"), ("new.typ", "New")],
    );
    let edited_id = edited.session(&app, "open", main, two).await;

    let unedited = Old::new(&app, "unedited").await;
    let main = unedited.remote.head();
    let unedited_id = unedited.session(&app, "open", main, main).await;

    // Main changed a line that the session changed too.
    let clash = Old::new(&app, "clash").await;
    clash.remote.push("Theirs", &[("main.typ", "= Theirs\n")]);
    clash
        .clone
        .find_remote("origin")
        .unwrap()
        .fetch(&["+refs/heads/main:refs/heads/main"], None, None)
        .unwrap();
    let base = clash.commit(
        clash.remote.head(),
        "Session base\n",
        &[("main.typ", "= Title\n")],
    );
    // Settling a conflict put another base on that one.
    let base = clash.commit(base, "Session base\n", &[]);
    let tip = clash.commit(base, "Autosave", &[("main.typ", "= Mine\n")]);
    let clash_id = clash.session(&app, "open", base, tip).await;

    // The server died after moving the ref and before writing down the base.
    let halfway = Old::new(&app, "halfway").await;
    let was = halfway.remote.head();
    let base = halfway.commit(was, "Session base\n", &[("notes.typ", "Settled.\n")]);
    let tip = halfway.commit(base, "Autosave", &[("main.typ", "= Mine\n")]);
    let halfway_id = halfway.session(&app, "open", was, tip).await;

    app.launch().await;
    let ada = app.staff("ada").await;
    for (old, id, changes) in [
        (&edited, edited_id, vec!["main.typ", "new.typ"]),
        (&unedited, unedited_id, vec![]),
        (&clash, clash_id, vec!["main.typ"]),
        (&halfway, halfway_id, vec!["main.typ"]),
    ] {
        let (repo, open) = open_commit(&app, id).await;
        let session = ada.session(&old.name, &id.to_string());
        assert_eq!(session.changes().await, changes, "{}", old.name);
        let view = session.view().await;
        assert_eq!(view["title"], "Old");
        assert_eq!(view["main_commit"], old.remote.head().to_string());
        let base = repo.find_commit(open).unwrap().parent_id(0).unwrap();
        assert_eq!(view["base_commit"], base.to_string());
        let again = ada
            .post(&format!("/api/w/{}/sessions", old.name), json!({}))
            .await
            .json();
        assert_eq!(again, json!({ "id": id, "created": false }));
    }

    let session = ada.session("clash", &clash_id.to_string());
    session.conflict("main.typ").await;
    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
    let session = ada.session("edited", &edited_id.to_string());
    session.commit("Mine").await.ok();
    assert_eq!(edited.remote.read("main.typ").unwrap(), "= Mine\n");
    assert_eq!(edited.remote.read("new.typ").unwrap(), "New");
    assert!(session.changes().await.is_empty());
    open_commit(&app, edited_id).await;

    // Starting again changes nothing.
    let (_, before) = open_commit(&app, clash_id).await;
    app.restart().await;
    assert_eq!(open_commit(&app, clash_id).await.1, before);
}

/// A discarded session goes, but not the copies made when it was discarded.
#[tokio::test]
async fn saved_versions_outlive_the_closed_sessions_they_were_in() {
    let mut app = old_app().await;
    let both = Old::new(&app, "both").await;
    let main = both.remote.head();
    let closed = both.session(&app, "closed", main, main).await;
    let open = both.session(&app, "open", main, main).await;
    both.save(&app, closed, "Kept.\n").await;
    let only = Old::new(&app, "only").await;
    let main = only.remote.head();
    let closed = only.session(&app, "closed", main, main).await;
    only.save(&app, closed, "Kept too.\n").await;
    // Its clone was lost, but has nothing that the remote doesn't.
    let lost = Old::new(&app, "lost").await;
    let main = lost.remote.head();
    let closed = lost.session(&app, "closed", main, main).await;
    lost.save(&app, closed, "Not lost.\n").await;
    std::fs::remove_dir_all(lost.clone.path()).unwrap();
    let neither = Old::new(&app, "neither").await;
    let main = neither.remote.head();
    neither.session(&app, "closed", main, main).await;

    app.launch().await;
    let ada = app.staff("ada").await;
    for (name, content) in [
        ("both", "Kept.\n"),
        ("only", "Kept too.\n"),
        ("lost", "Not lost.\n"),
    ] {
        let kept = ada.log(name, "saved", "person=ada").await;
        assert_eq!(kept.len(), 1, "{name}");
        assert_eq!(kept[0]["time"], 1700000000);
        assert_eq!(kept[0]["files"][0]["path"], "main.typ");
        assert_eq!(ada.saved(name, &kept[0]["id"]).await, content);
    }
    let sessions = async |name: &str| {
        let view = ada.get(&format!("/api/w/{name}")).await.json();
        let sessions = view["sessions"].as_array().unwrap().clone();
        sessions.iter().map(|s| s["id"].clone()).collect::<Vec<_>>()
    };
    assert_eq!(sessions("both").await, [json!(open)]);
    assert_eq!(sessions("only").await.len(), 1);
    assert_eq!(sessions("lost").await.len(), 1);
    assert_eq!(sessions("neither").await, [] as [Value; 0]);
    let new = ada.start_session("only").await;
    assert!(new.changes().await.is_empty());
    open_commit(&app, new.id.parse().unwrap()).await;
}

/// The server doesn't start over changes it can't find, and leaves everything
/// as it was, so that they can be put back.
#[tokio::test]
async fn a_session_that_cannot_be_converted_is_left_as_it_was() {
    let mut app = old_app().await;
    let old = Old::new(&app, "docs").await;
    let main = old.remote.head();
    let tip = old.commit(main, "Autosave", &[("main.typ", "= Mine\n")]);
    let id = old.session(&app, "open", main, tip).await;
    let name = format!("refs/editor/sessions/{id}");
    old.clone.find_reference(&name).unwrap().delete().unwrap();

    app.fails_to_start().await;
    assert!(app.log().contains(&id.to_string()), "{}", app.log());
    let base: String = sqlx::query_scalar("SELECT base_commit FROM edit_sessions WHERE id = $1")
        .bind(id)
        .fetch_one(&mut connect(&app).await)
        .await
        .unwrap();
    assert_eq!(base, main.to_string());

    old.clone.reference(&name, tip, false, "").unwrap();
    app.launch().await;
    let ada = app.staff("ada").await;
    let session = ada.session("docs", &id.to_string());
    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
    open_commit(&app, id).await;
}

#[tokio::test]
async fn the_tables_refuse_a_session_without_an_open_commit() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let id: Uuid = session.id.parse().unwrap();
    let (_, open) = open_commit(&app, id).await;
    let open = open.to_string();

    let mut db = connect(&app).await;
    let upper = open.to_uppercase().replace(|c: char| c.is_numeric(), "A");
    let bad = [None, Some(""), Some("main"), Some(&open[1..]), Some(&upper)];
    for commit in bad {
        let update = sqlx::query("UPDATE edit_sessions SET open_commit = $1 WHERE id = $2")
            .bind(commit)
            .bind(id)
            .execute(&mut db)
            .await;
        assert!(update.is_err(), "took {commit:?} as an open commit");
        let insert = sqlx::query(
            "INSERT INTO edit_sessions (workspace_id, title, open_commit)
             SELECT id, 'Bad', $1 FROM workspaces",
        )
        .bind(commit)
        .execute(&mut db)
        .await;
        assert!(insert.is_err(), "took {commit:?} for a new session");
    }
    let insert = |workspace: &'static str| {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO edit_sessions (workspace_id, title, open_commit)
             VALUES ({workspace}, 'Bad', $1)"
        )))
        .bind(open.clone())
    };
    for workspace in ["NULL", "gen_random_uuid()"] {
        let inserted = insert(workspace).execute(&mut db).await;
        assert!(inserted.is_err(), "took {workspace} as a workspace");
    }
    assert!(session.changes().await.is_empty());
}

/// Git keeps the open commit through everything that replaces it, and only it.
#[tokio::test]
async fn an_open_commit_has_the_one_ref_that_keeps_it() {
    let mut app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let id: Uuid = session.id.parse().unwrap();
    open_commit(&app, id).await;
    session.write("draft.typ", "Draft.\n").await.ok();
    let draft = session.post("discard", json!({ "path": "draft.typ" }));
    let draft = draft.await.json()["saved"].clone();
    session.write("main.typ", "= Mine\n").await.ok();
    open_commit(&app, id).await;
    session.rename("notes.typ", "renamed.typ").await.ok();
    open_commit(&app, id).await;
    let theirs = remote.push("Theirs", &[("main.typ", "= Theirs\n")]);
    session.follows(theirs).await;
    open_commit(&app, id).await;
    session.resolve("main.typ", "mine").await.ok();
    open_commit(&app, id).await;
    session.commit_only("Mine", &["main.typ"]).await.ok();
    let (repo, open) = open_commit(&app, id).await;

    // A server that died in between left these.
    app.crash();
    let base = repo.find_commit(open).unwrap().parent_id(0).unwrap();
    let other = Uuid::new_v4();
    for unused in [format!("{id}/{base}"), format!("{other}/{open}")] {
        let name = format!("refs/editor/open/{unused}");
        repo.reference(&name, base, false, "").unwrap();
    }
    app.restart().await;
    assert_eq!(open_commit(&app, id).await.1, open);

    let gc = Command::new("git")
        .args(["gc", "--quiet", "--prune=now"])
        .current_dir(repo.path())
        .status()
        .unwrap();
    assert!(gc.success());
    app.restart().await;
    assert_eq!(session.files().await, ["main.typ", "renamed.typ"]);
    assert_eq!(session.changes().await, ["renamed.typ"]);
    // What was replaced is kept as well.
    assert_eq!(ada.saved("docs", &draft).await, "Draft.\n");
}

/// What was saved is all in Postgres, so a session whose clone was lost doesn't
/// keep the server, and the other workspaces, from starting.
#[tokio::test]
async fn saved_versions_are_kept_without_the_clone() {
    let mut app = old_app().await;
    let lost = Old::new(&app, "lost").await;
    let main = lost.remote.head();
    let id = lost.session(&app, "open", main, main).await;
    lost.save(&app, id, "Not lost.\n").await;
    let open = lost.commit(lost.commit(main, "Session base", &[]), "Open", &[]);
    let mut db = connect(&app).await;
    lost.converted(&mut db, id, open, 14).await;
    std::fs::remove_dir_all(lost.clone.path()).unwrap();

    app.launch().await;
    let ada = app.staff("ada").await;
    let kept = ada.log("lost", "saved", "").await;
    assert_eq!(kept.len(), 1, "{}", app.log());
    let content = ada.saved("lost", &kept[0]["id"]).await;
    assert_eq!(content, "Not lost.\n");
}

/// A saved version keeps its old link. Nobody knows whether it could be run,
/// so restoring it leaves that as it is.
#[tokio::test]
async fn a_saved_version_is_found_by_its_old_id_and_has_no_mode() {
    let mut app = old_app().await;
    let old = Old::new(&app, "docs").await;
    let main = old.remote.head();
    let id = old.session(&app, "open", main, main).await;
    old.save(&app, id, "Saved.\n").await;
    let saved: Uuid = sqlx::query_scalar("SELECT id FROM saved_versions")
        .fetch_one(&mut connect(&app).await)
        .await
        .unwrap();
    app.launch().await;
    let ada = app.staff("ada").await;
    let listed = ada.log("docs", "saved", "").await;
    let entry = ada.get(&format!("/api/w/docs/log/{saved}")).await.json();
    assert_eq!(entry["id"], listed[0]["id"]);
    let content = ada.saved_file("docs", &saved.to_string(), "main.typ").await;
    assert_eq!(content, "Saved.\n");

    let session = ada.session("docs", &id.to_string());
    let restore = json!({ "path": "main.typ", "commit": entry["id"] });
    for is_executable in [true, false] {
        if is_executable {
            old.remote.make_executable("Runs", "main.typ");
        } else {
            old.remote
                .push("Runs no more", &[("main.typ", "= Other\n")]);
        }
        let head = old.remote.head();
        assert_eq!(old.remote.is_executable_at(head, "main.typ"), is_executable);
        session.commit("Follow").await.ok();
        session.post("restore", restore.clone()).await.ok();
        session.commit("Restored").await.ok();
        let head = old.remote.head();
        assert_eq!(old.remote.read("main.typ").unwrap(), "Saved.\n");
        assert_eq!(old.remote.is_executable_at(head, "main.typ"), is_executable);
    }
}

/// A conflict settled before our side of it was a commit is still recorded by
/// the commit that takes its file.
#[tokio::test]
async fn conflicts_settled_before_are_still_recorded() {
    let mut app = old_app().await;
    let old = Old::new(&app, "old").await;
    let main = old.remote.head();
    let mixed = old.commit(main, "Autosave", &[("main.typ", "= Mixed\n")]);
    let session = old.session(&app, "open", main, mixed).await;
    sqlx::query(
        "INSERT INTO settled_conflicts (session_id, path, ours, settled_by)
         VALUES ($1, 'main.typ', $2, 'ada')",
    )
    .bind(session)
    .bind(&b"= Mine\n"[..])
    .execute(&mut connect(&app).await)
    .await
    .unwrap();

    app.restart().await;
    let ada = app.staff("ada").await;
    let session = ada.session("old", &session.to_string());
    // Nothing of it was replaced, so it isn't a saved copy.
    assert!(ada.log("old", "saved", "").await.is_empty());
    session.commit("Mixed").await.ok();
    let parents = old.remote.parents(old.remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(old.remote.parents(parents[1]), [main]);
    assert_eq!(
        old.remote.read_at(parents[1], "main.typ").unwrap(),
        "= Mine\n"
    );
}

/// Git can have deleted the commit that a conflict was with after a force push.
/// Nothing can be put on top of it then, which doesn't keep the server from starting.
#[tokio::test]
async fn a_conflict_with_a_commit_that_is_gone_does_not_stop_the_server() {
    let mut app = old_app().await;
    let old = Old::new(&app, "old").await;
    let main = old.remote.head();
    let session = old.session(&app, "open", main, main).await;
    let base = old.commit(main, "Session base", &[]);
    let open = old.commit(base, "Open", &[("main.typ", "= Mixed\n")]);
    let mut db = connect(&app).await;
    old.converted(&mut db, session, open, 16).await;
    sqlx::query(
        "INSERT INTO settled_conflicts (session_id, path, ours, main_commit, settled_by)
         VALUES ($1, 'main.typ', $2, $3, 'ada')",
    )
    .bind(session)
    .bind(&b"= Mine\n"[..])
    .bind("1".repeat(40))
    .execute(&mut db)
    .await
    .unwrap();

    app.restart().await;
    let ada = app.staff("ada").await;
    let session = ada.session("old", &session.to_string());
    session.commit("Mixed").await.ok();
    assert_eq!(old.remote.parents(old.remote.head()).len(), 1);
}

/// Documents from before migration 19: one behind git, one with an edit that
/// isn't in git yet, and one whose file is gone.
#[tokio::test]
async fn documents_from_before_are_brought_in_line_with_git() {
    let mut app = old_app().await;
    let old = Old::new(&app, "old").await;
    let main = old.remote.head();
    let session = old.session(&app, "open", main, main).await;
    let base = old.commit(main, "Session base", &[]);
    let open = old.commit(base, "Uncommitted changes", &[("main.typ", "= Newer\n")]);
    let mut db = connect(&app).await;
    old.converted(&mut db, session, open, 18).await;
    let [behind, unsaved, gone] = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
    let text = |text: &str| {
        let doc = Doc::new();
        doc.get_or_insert_text("content")
            .push(&mut doc.transact_mut(), text);
        doc
    };
    let whole = |doc: &Doc| {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    };
    let mut notes = text("Notes.\n");
    for (id, path, snapshot) in [
        (behind, "main.typ", whole(&text("= Title\n"))),
        (unsaved, "notes.typ", whole(&notes)),
        (gone, "gone.typ", whole(&text("Gone.\n"))),
    ] {
        sqlx::query(
            "INSERT INTO live_docs (session_id, path, doc_id, snapshot) VALUES ($1, $2, $3, $4)",
        )
        .bind(session)
        .bind(path)
        .bind(id)
        .bind(snapshot)
        .execute(&mut db)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO live_doc_updates (doc_id, update) VALUES ($1, $2)")
        .bind(unsaved)
        .bind(browser::edit(&mut notes, |t, txn| t.push(txn, "Typed.\n")))
        .execute(&mut db)
        .await
        .unwrap();

    // One lost clone doesn't keep the others from starting, or lose what git lacks.
    let lost = Old::new(&app, "lost").await;
    let elsewhere = Uuid::new_v4();
    let [saved, unread] = [Uuid::new_v4(), Uuid::new_v4()];
    sqlx::query(
        "INSERT INTO edit_sessions
         SELECT (jsonb_populate_record(s, jsonb_build_object('id', $1, 'workspace_id', $2))).*
         FROM edit_sessions s WHERE id = $3",
    )
    .bind(elsewhere)
    .bind(lost.id)
    .bind(session)
    .execute(&mut db)
    .await
    .unwrap();
    let only_copy = whole(&text("Lost.\n"));
    for (id, path) in [(saved, "main.typ"), (unread, "notes.typ")] {
        sqlx::query(
            "INSERT INTO live_docs (session_id, path, doc_id, snapshot) VALUES ($1, $2, $3, $4)",
        )
        .bind(elsewhere)
        .bind(path)
        .bind(id)
        .bind(&only_copy)
        .execute(&mut db)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO live_doc_updates (doc_id, update) VALUES ($1, $2)")
        .bind(unread)
        .bind(whole(&text("Typed.\n")))
        .execute(&mut db)
        .await
        .unwrap();
    std::fs::remove_dir_all(clone_path(&app, lost.id)).unwrap();

    app.restart().await;
    let mut left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM documents")
        .fetch_all(&mut db)
        .await
        .unwrap();
    left.sort();
    let mut expected = vec![behind, unsaved, unread];
    expected.sort();
    assert_eq!(left, expected);
    let set_aside: (Uuid, String, Vec<u8>) =
        sqlx::query_as("SELECT session_id, path, snapshot FROM unread_documents")
            .fetch_one(&mut db)
            .await
            .unwrap();
    assert_eq!(set_aside, (elsewhere, "main.typ".into(), only_copy));
    let ada = app.staff("ada").await;
    let session = ada.session("old", &session.to_string());
    let mut a = session.live().await;
    assert_eq!(a.open("main.typ").await, "= Newer\n");
    assert_eq!(a.id("main.typ"), behind);
    assert_eq!(a.open("notes.typ").await, "Notes.\nTyped.\n");
    assert_eq!(a.id("notes.typ"), unsaved);
    session.saved("notes.typ", "Notes.\nTyped.\n").await;
}

/// Files from before migration 20, which had no ids: a renamed one is the same
/// file, and one with a document has the id of that.
#[tokio::test]
async fn files_from_before_get_the_ids_of_their_documents() {
    let mut app = old_app().await;
    let old = Old::new(&app, "old").await;
    let main = old.remote.head();
    let session = old.session(&app, "open", main, main).await;
    let base = old.commit(main, "Session base", &[]);
    let open = {
        let base = old.clone.find_commit(base).unwrap();
        let tree = base.tree().unwrap();
        let notes = tree.get_name("notes.typ").unwrap().id();
        let mut update = git2::build::TreeUpdateBuilder::new();
        update.remove("notes.typ").unwrap();
        update
            .upsert("diary.typ", notes, git2::FileMode::Blob)
            .unwrap();
        let tree = update.create_updated(&old.clone, &tree).unwrap();
        let tree = old.clone.find_tree(tree).unwrap();
        let sig = Signature::now("BMT Typst", "typst@berkeley.mt").unwrap();
        let message = "Uncommitted changes";
        let open = old.clone.commit(None, &sig, &sig, message, &tree, &[&base]);
        open.unwrap()
    };
    let mut db = connect(&app).await;
    old.converted(&mut db, session, open, 19).await;
    let [diary, gone] = [Uuid::new_v4(), Uuid::new_v4()];
    let doc = Doc::new();
    doc.get_or_insert_text("content")
        .push(&mut doc.transact_mut(), "Notes.\n");
    let snapshot = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    for (id, path) in [(diary, "diary.typ"), (gone, "gone.typ")] {
        sqlx::query(
            "INSERT INTO documents (id, session_id, path, snapshot) VALUES ($1, $2, $3, $4)",
        )
        .bind(id)
        .bind(session)
        .bind(path)
        .bind(&snapshot)
        .execute(&mut db)
        .await
        .unwrap();
    }
    // Under both of its names, as it was then.
    sqlx::query(
        "INSERT INTO open_commit_authors (session_id, path, user_id)
         VALUES ($1, 'diary.typ', 'ada'), ($1, 'notes.typ', 'ada')",
    )
    .bind(session)
    .execute(&mut db)
    .await
    .unwrap();

    // A session whose repository can't be read waits for a start where it can.
    let clone = clone_path(&app, old.id);
    let away = clone.with_extension("away");
    std::fs::rename(&clone, &away).unwrap();
    app.restart().await;
    app.crash();
    // The start can have made an empty one by now.
    let _ = std::fs::remove_dir_all(&clone);
    std::fs::rename(&away, &clone).unwrap();

    app.restart().await;
    open_commit(&app, session).await;
    let ada = app.staff("ada").await;
    let changes = ada.session("old", &session.to_string()).view().await["changes"].clone();
    let renamed = json!([
        { "id": diary, "path": "diary.typ", "kind": "renamed", "from": "notes.typ" }
    ]);
    assert_eq!(changes, renamed);
    let documents: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM documents")
        .fetch_all(&mut db)
        .await
        .unwrap();
    assert_eq!(documents, [diary]);
    let authors: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT file_id, user_id FROM open_commit_authors")
            .fetch_all(&mut db)
            .await
            .unwrap();
    assert_eq!(authors, [(diary, "ada".to_owned())]);
}

/// Leaves the session as a server did that only kept our sides of settled
/// conflicts in refs, and didn't say in the open commit which of them wait.
async fn forget_settled(app: &App, session: Uuid) {
    let (repo, open) = open_commit(app, session).await;
    let mut db = connect(app).await;
    let open = repo.find_commit(open).unwrap();
    let (base, side) = (open.parent(0).unwrap(), open.parent(1).unwrap());
    let sig = side.author();
    let settled = side.tree().unwrap();
    let settled = settled.get_name("settled").expect("sides that wait");
    let settled = repo.find_blob(settled.id()).unwrap();
    for waiting in serde_json::from_slice::<Vec<Value>>(settled.content()).unwrap() {
        let commit = Oid::from_str(waiting["commit"].as_str().unwrap()).unwrap();
        let mut message = repo
            .find_commit(commit)
            .unwrap()
            .message()
            .unwrap()
            .to_owned();
        for id in waiting["ids"].as_array().unwrap() {
            message.push_str(&format!("\nSession-file: {}", id.as_str().unwrap()));
        }
        let kept = repo.find_commit(commit).unwrap();
        let old = kept.amend(None, None, None, None, Some(&message), None);
        let old = old.unwrap();
        let name = |commit| format!("refs/editor/settled/{session}/{commit}");
        repo.reference(&name(old), old, false, "").unwrap();
        repo.find_reference(&name(commit))
            .unwrap()
            .delete()
            .unwrap();
    }
    let mut without = repo.treebuilder(Some(&side.tree().unwrap())).unwrap();
    without.remove("settled").unwrap();
    let without = repo.find_tree(without.write().unwrap()).unwrap();
    let message = side.message().unwrap();
    let side = repo.commit(None, &sig, &sig, message, &without, &[]);
    let side = repo.find_commit(side.unwrap()).unwrap();
    let (author, message) = (open.author(), open.message().unwrap());
    let tree = open.tree().unwrap();
    let old = repo
        .commit(None, &author, &author, message, &tree, &[&base, &side])
        .unwrap();
    let name = format!("refs/editor/open/{session}/{old}");
    repo.reference(&name, old, false, "").unwrap();
    sqlx::query("UPDATE edit_sessions SET open_commit = $2 WHERE id = $1")
        .bind(session)
        .bind(old.to_string())
        .execute(&mut db)
        .await
        .unwrap();
    sqlx::query("DROP TABLE sessions_without_settled")
        .execute(&mut db)
        .await
        .unwrap();
    sqlx::query("DELETE FROM _sqlx_migrations WHERE version = 21")
        .execute(&mut db)
        .await
        .unwrap();
}

/// Conflicts that were settled before the open commit said so go with their
/// files, by the names those have now, and once.
#[tokio::test]
async fn sides_that_waited_before_the_update_still_go_with_their_files() {
    let mut app = App::start().await;
    let files = [
        ("a.typ", "= A\n\nStart.\n\nThe end of a.\n"),
        ("b.typ", "B.\n"),
        ("c.typ", "C.\n"),
        ("other.typ", "Other.\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mine = "= A\n\nMine.\n\nThe end of a.\n";
    let theirs = "= A\n\nTheirs.\n\nThe end of a.\n";
    session.write("a.typ", mine).await.ok();
    session.write("b.typ", "My b.\n").await.ok();
    session.write("c.typ", "My c.\n").await.ok();
    for (path, text, side) in [
        ("c.typ", "Their c.\n", "mine"),
        ("b.typ", "Their b.\n", "theirs"),
        ("a.typ", theirs, "mine"),
    ] {
        remote.push("Theirs", &[(path, text)]);
        session.conflict(path).await;
        session.resolve(path, side).await.ok();
    }
    session.rename("b.typ", "bee.typ").await.ok();
    session.commit_only("C", &["c.typ"]).await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 2);
    let head = remote.rename("a.typ", "main/a.typ", theirs);
    session.follows(head).await;
    session.rename("main/a.typ", "ours.typ").await.ok();
    session.write("other.typ", "Mine.\n").await.ok();

    let id = Uuid::parse_str(&session.id).unwrap();
    app.crash();
    forget_settled(&app, id).await;
    app.restart().await;
    // Another start changes nothing.
    let (_, open) = open_commit(&app, id).await;
    app.restart().await;
    assert_eq!(open_commit(&app, id).await.1, open);

    let ada = app.staff("ada").await;
    let session = ada.session("docs", &id.to_string());
    session.commit_only("Other", &["other.typ"]).await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
    for (path, was, text) in [("ours.typ", "a.typ", mine), ("bee.typ", "b.typ", "My b.\n")] {
        session.commit_only("One", &[path]).await.ok();
        let parents = remote.parents(remote.head());
        assert_eq!(parents.len(), 2);
        assert_eq!(remote.read_at(parents[1], was).unwrap(), text);
        let history = ada.log("docs", "commit", &format!("path={path}")).await;
        assert_eq!(history[0]["resolved"]["paths"], json!([path]));
        assert_eq!(history[0]["resolved"]["ours"][path]["path"], was);
    }
    session.write("bee.typ", "Later.\n").await.ok();
    session.commit("Later").await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);

    let saved = ada.log("docs", "saved", "").await;
    let saved = saved.iter().find(|e| e["summary"] == "Saved copy of b.typ");
    let commit = saved.expect("what main's version replaced")["id"].as_str();
    let text = ada.saved_file("docs", commit.unwrap(), "b.typ").await;
    assert!(text.contains("My b."), "{text}");
}
