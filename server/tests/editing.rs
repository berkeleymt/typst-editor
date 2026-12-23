//! Two people editing one session.

mod support;

use std::time::Duration;

use reqwest::StatusCode;
use sqlx::{Connection, PgConnection};
use support::{App, STAFF};
use yrs::Text;

const FILES: &[(&str, &str)] = &[
    ("main.typ", "= Title\n\nFirst line.\n"),
    ("notes/a.typ", "A\n"),
];

#[tokio::test]
async fn what_one_person_types_and_deletes_reaches_the_other_and_is_saved() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;

    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let mut a = session.live().await;
    let mut g = graces.live().await;
    assert_eq!(a.open("main.typ").await, "= Title\n\nFirst line.\n");
    assert_eq!(g.open("main.typ").await, "= Title\n\nFirst line.\n");

    a.append("main.typ", "Ada was here.\n").await;
    g.shows("main.typ", "= Title\n\nFirst line.\nAda was here.\n")
        .await;
    session
        .saved("main.typ", "= Title\n\nFirst line.\nAda was here.\n")
        .await;

    // Only deleting: nothing new is typed.
    g.remove("main.typ", 9, 12).await;
    a.shows("main.typ", "= Title\n\nAda was here.\n").await;
    session
        .saved("main.typ", "= Title\n\nAda was here.\n")
        .await;

    // Typing and taking it back, as undo does.
    a.insert("main.typ", 0, "oops").await;
    a.remove("main.typ", 0, 4).await;
    a.append("main.typ", "!").await;
    g.shows("main.typ", "= Title\n\nAda was here.\n!").await;
    a.remove("main.typ", 23, 1).await;
    g.shows("main.typ", "= Title\n\nAda was here.\n").await;
    session
        .saved("main.typ", "= Title\n\nAda was here.\n")
        .await;
}

#[tokio::test]
async fn a_duplicate_has_what_was_just_typed_and_replaces_nothing() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut live = session.live().await;
    live.open("notes/a.typ").await;
    let mut graces_live = graces.live().await;
    graces_live.open("notes/a.typ").await;
    live.append("notes/a.typ", "typed\n").await;
    // Once Grace has it, so does the server.
    graces_live.shows("notes/a.typ", "A\ntyped\n").await;
    let url = format!("{}/duplicate", session.path);
    let body = serde_json::json!({ "path": "notes/a.typ" });
    let (first, second) =
        tokio::join!(ada.post(&url, body.clone()), grace.post(&url, body.clone()));
    let mut copies =
        [first.ok().json(), second.ok().json()].map(|c| c.as_str().unwrap().to_owned());
    copies.sort();
    assert_eq!(copies, ["notes/a-copy-2.typ", "notes/a-copy.typ"]);
    for copy in &copies {
        assert_eq!(graces.read(copy).await.ok().text(), "A\ntyped\n");
    }

    ada.post(&url, serde_json::json!({ "path": "notes" }))
        .await
        .expect(StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn search_finds_what_was_just_typed() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    let mut g = grace.session("docs", &session.id).live().await;
    a.open("main.typ").await;
    g.open("main.typ").await;

    a.insert("main.typ", 0, "Badger\n\n").await;
    // Once Grace has it, so does the server.
    g.shows("main.typ", "Badger\n\n= Title\n\nFirst line.\n")
        .await;
    let search = async |text: &str| {
        ada.get(&format!("{}/search?q={text}", session.path))
            .await
            .json()
    };
    assert_eq!(search("badger").await[0]["line"], 1);
    assert_eq!(search("title").await[0]["line"], 3);
    let found = ada
        .get(&format!("{}/matches?q=badger", session.path))
        .await
        .json();
    assert_eq!(
        found,
        serde_json::json!([{ "path": "main.typ", "matches": 1 }])
    );
}

/// A file with Windows line endings is edited as `\n` lines, as the editor
/// shows it, and saved with its `\r\n` endings, the edit where it was made.
#[tokio::test]
async fn a_file_with_windows_line_endings_keeps_them_and_edits_land_in_place() {
    let app = App::start().await;
    app.workspace("docs", &[("main.typ", "one\r\ntwo\r\nthree\r\n")])
        .await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    assert_eq!(a.open("main.typ").await, "one\ntwo\nthree\n");
    // At the end of "two", by the offset the editor has.
    a.insert("main.typ", 7, "!").await;
    session.saved("main.typ", "one\r\ntwo!\r\nthree\r\n").await;
}

/// Postgres refuses to store one edit. Nobody gets it, and Ada is cut off:
/// connecting again sends it, and then a crash doesn't lose it.
#[tokio::test]
async fn an_edit_that_could_not_be_stored_is_sent_again_and_survives_a_crash() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let mut a = session.live().await;
    let mut g = graces.live().await;
    let start = a.open("main.typ").await;
    g.open("main.typ").await;

    app.refuse_edits().await;
    a.append("main.typ", "During. ").await;
    assert!(a.ended().await, "Ada's browser thinks it was stored");
    g.listen(Duration::from_millis(500)).await;
    assert_eq!(g.text("main.typ"), start);
    app.accept_edits().await;

    let held = a.take("main.typ");
    let mut a = session.live().await;
    a.open_with("main.typ", held).await;
    a.append("main.typ", "After.").await;
    let full = format!("{start}During. After.");
    g.shows("main.typ", &full).await;

    a.vanish();
    g.vanish();
    app.restart().await;
    let mut g = graces.live().await;
    assert_eq!(g.open("main.typ").await, full);
    graces.saved("main.typ", &full).await;
}

/// An edit that builds on one the server never got isn't kept in part: the
/// browser is cut off, and sends both as it connects again.
#[tokio::test]
async fn an_edit_that_builds_on_a_lost_one_is_sent_again_with_it() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    let start = a.open("main.typ").await;
    let end = start.len() as u32;
    a.edit_unsent("main.typ", |t, txn| t.insert(txn, end, "Lost. "));
    a.append("main.typ", "Next.").await;
    a.ask_received().await;
    assert!(a.ended().await);
    assert_eq!(a.received, 0);

    let held = a.take("main.typ");
    let mut a = session.live().await;
    let full = format!("{start}Lost. Next.");
    assert_eq!(a.open_with("main.typ", held).await, full);
    session.saved("main.typ", &full).await;
}

/// A document keeps its history when its file is changed or moved while nobody
/// has it open, and a file made again gets a new one.
#[tokio::test]
async fn a_document_is_the_same_until_its_file_is_deleted() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    let ids = async |db: &mut PgConnection| -> Vec<(String, String)> {
        let documents = "SELECT path, id::text FROM documents ORDER BY path";
        sqlx::query_as(documents).fetch_all(db).await.unwrap()
    };
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.open("notes/a.typ").await;
    a.vanish();
    let before = ids(&mut db).await;
    let [(_, main), (_, note)] = &before[..] else {
        panic!("{before:?}")
    };

    // The two swap names.
    session.write("main.typ", "Other text.\n").await.ok();
    session.rename("main.typ", "tmp.typ").await.ok();
    session.rename("notes/a.typ", "main.typ").await.ok();
    session.rename("tmp.typ", "notes/a.typ").await.ok();
    let swapped = [
        ("main.typ".to_owned(), note.clone()),
        ("notes/a.typ".to_owned(), main.clone()),
    ];
    assert_eq!(ids(&mut db).await, swapped);
    let mut a = session.live().await;
    assert_eq!(a.open("notes/a.typ").await, "Other text.\n");
    assert_eq!(a.open("main.typ").await, "A\n");

    session.remove("main.typ").await.ok();
    assert!(a.until(|a| a.closed.contains("main.typ")).await);
    assert_eq!(ids(&mut db).await, swapped[1..]);
    session.write("main.typ", "A\n").await.ok();
    let mut a = session.live().await;
    a.open("main.typ").await;
    let after = ids(&mut db).await;
    assert!(after[0].1 != *note && after[0].1 != *main, "{after:?}");
}

/// Nobody has opened a file for a month: its document goes, and the next one to
/// open it gets another with the same text.
#[tokio::test]
async fn a_document_nobody_opens_for_a_month_is_deleted() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    let text = a.open("main.typ").await;
    a.open("notes/a.typ").await;
    let old = a.doc_id("main.typ").unwrap().to_vec();
    a.vanish();
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    sqlx::raw_sql(
        "UPDATE documents SET opened_at = now() - interval '31 days' WHERE path = 'main.typ'",
    )
    .execute(&mut db)
    .await
    .unwrap();

    let mut a = session.live().await;
    a.listen(Duration::from_millis(500)).await;
    let left: Vec<String> = sqlx::query_scalar("SELECT path FROM documents")
        .fetch_all(&mut db)
        .await
        .unwrap();
    assert_eq!(left, ["notes/a.typ"]);
    assert_eq!(a.open("main.typ").await, text);
    assert_ne!(a.doc_id("main.typ").unwrap(), old);
}

/// Postgres is still refusing when the autosave comes, and then the server
/// crashes. Ada's browser has the edit, so it is there once: not undone by
/// what was logged before it, nor repeated.
#[tokio::test]
async fn an_autosave_while_edits_can_not_be_logged_neither_undoes_nor_repeats_them() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    for before in ["", "Before. "] {
        let mut a = session.live().await;
        let start = a.open("main.typ").await;
        let doc_id = a.doc_id("main.typ").unwrap().to_vec();
        if !before.is_empty() {
            a.append("main.typ", before).await;
            a.listen(Duration::from_millis(500)).await;
        }
        app.refuse_edits().await;
        a.append("main.typ", "During. ").await;
        a.listen(Duration::from_secs(3)).await;
        let held = a.take("main.typ");
        a.vanish();
        app.accept_edits().await;
        app.restart().await;

        let full = format!("{start}{before}During. ");
        let mut a = session.live().await;
        a.reopen("main.typ", held, &doc_id).await;
        session.saved("main.typ", &full).await;
        assert_eq!(a.text("main.typ"), full);
        a.vanish();
    }
}

/// A browser stops keeping an edit safe once it hears that the server has it,
/// so it doesn't hear that while Postgres refuses to store the edit.
#[tokio::test]
async fn an_edit_is_confirmed_only_once_it_is_stored() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "Stored. ").await;
    a.ask_received().await;
    assert!(a.until(|a| a.received == 1).await);

    app.refuse_edits().await;
    a.append("main.typ", "Refused. ").await;
    a.ask_received().await;
    assert!(a.ended().await);
    assert_eq!(a.received, 1);
}

/// Grace types while disconnected, the server restarts, and Ada commits a
/// different file. Grace's text must still be hers when she reconnects.
#[tokio::test]
async fn text_typed_offline_survives_a_restart_and_someone_elses_commit() {
    let mut app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut g = graces.live().await;
    g.open("main.typ").await;
    let (before, offline) =
        g.leave_and_edit("main.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    app.restart().await;

    let mut a = session.live().await;
    a.open("notes/a.typ").await;
    a.append("notes/a.typ", "More.\n").await;
    session.saved("notes/a.typ", "A\nMore.\n").await;
    session.commit("Add to the notes").await.ok();
    assert_eq!(remote.read("notes/a.typ").unwrap(), "A\nMore.\n");

    let mut g = graces.live().await;
    let text = g.open_with("main.typ", offline).await;
    assert_eq!(
        g.doc_id("main.typ").unwrap(),
        before,
        "the file became a different document, so her browser would throw its copy away"
    );
    assert_eq!(text, "= Title\n\nFirst line.\nTyped on the train.\n");
    session
        .saved("main.typ", "= Title\n\nFirst line.\nTyped on the train.\n")
        .await;
    a.open("main.typ").await;
    a.shows("main.typ", "= Title\n\nFirst line.\nTyped on the train.\n")
        .await;
}

/// Grace types while disconnected, Ada renames the file, and the server crashes
/// as soon as the rename is confirmed. Grace's text still follows the file.
#[tokio::test]
async fn text_typed_offline_follows_a_rename_confirmed_just_before_a_crash() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut g = graces.live().await;
    g.open("main.typ").await;
    let (doc_id, offline) =
        g.leave_and_edit("main.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    // Postgres is slow to move the document, so that a crash can come first.
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    sqlx::raw_sql("BEGIN; LOCK TABLE documents IN SHARE MODE")
        .execute(&mut db)
        .await
        .unwrap();
    let mut rename = std::pin::pin!(session.rename("main.typ", "moved.typ"));
    let confirmed = tokio::time::timeout(Duration::from_secs(2), &mut rename)
        .await
        .ok();
    if confirmed.is_none() {
        sqlx::raw_sql("COMMIT").execute(&mut db).await.unwrap();
        rename.await.ok();
    }
    app.crash();
    drop(db);
    app.restart().await;

    let mut g = graces.live().await;
    g.reopen("main.typ", offline, &doc_id).await;
    assert_eq!(
        g.moved.get("main.typ").map(String::as_str),
        Some("moved.typ"),
        "her browser wasn't told where the file went"
    );
    let offline = g.take("main.typ");
    let text = "= Title\n\nFirst line.\nTyped on the train.\n";
    assert_eq!(g.open_with("moved.typ", offline).await, text);
    graces.saved("moved.typ", text).await;
}

/// While Grace is offline, someone pushes a change to the file she is typing
/// in. Nobody has it open on the server at that moment. When she reconnects
/// she gets their change and keeps her own.
#[tokio::test]
async fn text_typed_offline_merges_with_a_push_made_meanwhile() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let grace = app.staff("grace").await;
    let session = grace.start_session("docs").await;

    let mut g = session.live().await;
    g.open("main.typ").await;
    let (before, offline) =
        g.leave_and_edit("main.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    remote.push("Retitle", &[("main.typ", "= New title\n\nFirst line.\n")]);
    session
        .saved("main.typ", "= New title\n\nFirst line.\n")
        .await;

    let mut g = session.live().await;
    let text = g.open_with("main.typ", offline).await;
    assert_eq!(g.doc_id("main.typ").unwrap(), before);
    assert_eq!(text, "= New title\n\nFirst line.\nTyped on the train.\n");
    session
        .saved(
            "main.typ",
            "= New title\n\nFirst line.\nTyped on the train.\n",
        )
        .await;
    session.commit("From the train").await.ok();
    assert_eq!(
        remote.read("main.typ").unwrap(),
        "= New title\n\nFirst line.\nTyped on the train.\n"
    );
}

/// A push changes the first and last lines while Grace, offline, types in
/// the middle. Her text stays where she typed it.
#[tokio::test]
async fn text_typed_offline_stays_in_place_when_a_push_changes_both_ends() {
    let app = App::start().await;
    let remote = app
        .workspace("docs", &[("main.typ", "one\ntwo\nthree\nfour\nfive\n")])
        .await;
    let grace = app.staff("grace").await;
    let session = grace.start_session("docs").await;
    let mut g = session.live().await;
    g.open("main.typ").await;
    let (doc_id, offline) = g.leave_and_edit("main.typ", |t, txn| t.insert(txn, 13, " GRACE"));

    let pushed = "ONE\nadded\ntwo\nthree\nfour\nFIVE\n";
    remote.push("Both ends", &[("main.typ", pushed)]);
    session.saved("main.typ", pushed).await;

    let mut g = session.live().await;
    g.reopen("main.typ", offline, &doc_id).await;
    let merged = "ONE\nadded\ntwo\nthree GRACE\nfour\nFIVE\n";
    session.saved("main.typ", merged).await;
    assert_eq!(g.text("main.typ"), merged);
}

/// Grace deletes a character offline while a push changes the lines around it.
/// It is her line's character that goes, wherever that line is now.
#[tokio::test]
async fn text_deleted_offline_goes_from_its_own_line_when_a_push_adds_or_removes_similar_ones() {
    let app = App::start().await;
    // The file, the byte Grace deletes, what is pushed, and both together.
    let cases = [
        // A copy is added after a last line that had no newline.
        (
            "Alpha\nBravo",
            7,
            "Alpha\nBravo\n\nAlpha\nBravo",
            "Alpha\nBavo\n\nAlpha\nBravo",
        ),
        (
            "== Intro\ntext\n",
            0,
            "== Preface\n== Intro\ntext\n",
            "== Preface\n= Intro\ntext\n",
        ),
        ("== Preface\n== Intro", 11, "== Intro", "= Intro"),
    ];
    for (i, (file, deleted, pushed, merged)) in cases.into_iter().enumerate() {
        let docs = format!("docs{i}");
        let remote = app.workspace(&docs, &[("main.typ", file)]).await;
        let grace = app.staff("grace").await;
        let session = grace.start_session(&docs).await;
        let mut g = session.live().await;
        g.open("main.typ").await;
        let (doc_id, offline) =
            g.leave_and_edit("main.typ", |t, txn| t.remove_range(txn, deleted, 1));

        remote.push("Similar lines", &[("main.typ", pushed)]);
        session.saved("main.typ", pushed).await;

        let mut g = session.live().await;
        g.reopen("main.typ", offline, &doc_id).await;
        session.saved("main.typ", merged).await;
    }
}

/// A push changes the file Ada has open. Her cursor stays where it was: what
/// she types next lands where she was typing, not at the top of the file.
#[tokio::test]
async fn a_push_to_the_open_file_changes_only_what_differs() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;

    // Her cursor sits at the end of "First line.", as a position that follows edits around it.
    let cursor = a.cursor_after("main.typ", "First line.");
    remote.push(
        "Retitle",
        &[("main.typ", "= A longer title\n\nFirst line.\n")],
    );
    a.shows("main.typ", "= A longer title\n\nFirst line.\n")
        .await;

    let at = a.resolve("main.typ", &cursor);
    a.insert("main.typ", at, " And more.").await;
    a.shows("main.typ", "= A longer title\n\nFirst line. And more.\n")
        .await;
    session
        .saved("main.typ", "= A longer title\n\nFirst line. And more.\n")
        .await;

    // The same when she restores an old version over the file: only the difference changes.
    let cursor = a.cursor_after("main.typ", "= A longer title");
    session
        .write(
            "main.typ",
            "= A longer title\n\nFirst line. And more.\nRestored.\n",
        )
        .await
        .ok();
    a.shows(
        "main.typ",
        "= A longer title\n\nFirst line. And more.\nRestored.\n",
    )
    .await;
    let at = a.resolve("main.typ", &cursor);
    a.insert("main.typ", at, "!").await;
    a.shows(
        "main.typ",
        "= A longer title!\n\nFirst line. And more.\nRestored.\n",
    )
    .await;
}

/// Ada renames the file Grace is typing in offline. Grace's edits follow the
/// file to its new name.
#[tokio::test]
async fn text_typed_offline_follows_a_file_renamed_meanwhile() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut a = session.live().await;
    a.open("notes/a.typ").await;
    let mut g = graces.live().await;
    g.open("notes/a.typ").await;
    let (doc_id, offline) =
        g.leave_and_edit("notes/a.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    // The whole folder, so the file moves without being named itself.
    session.rename("notes", "archive/2026").await.ok();
    // Ada had it open and is told where it went.
    assert!(a.until(|a| a.moved.contains_key("notes/a.typ")).await);
    assert_eq!(a.moved["notes/a.typ"], "archive/2026/a.typ");

    let mut g = graces.live().await;
    g.reopen("notes/a.typ", offline, &doc_id).await;
    assert_eq!(
        g.moved.get("notes/a.typ").map(String::as_str),
        Some("archive/2026/a.typ")
    );
    let offline = g.take("notes/a.typ");
    g.reopen("archive/2026/a.typ", offline, &doc_id).await;
    assert_eq!(g.doc_id("archive/2026/a.typ").unwrap(), doc_id);
    assert_eq!(g.text("archive/2026/a.typ"), "A\nTyped on the train.\n");
    session
        .saved("archive/2026/a.typ", "A\nTyped on the train.\n")
        .await;
    assert!(!session.files().await.contains(&"notes/a.typ".to_owned()));
}

/// Ada deletes the file Grace is typing in offline. The delete stands: Grace
/// is told the file is gone and it does not come back by itself.
#[tokio::test]
async fn a_file_deleted_meanwhile_stays_deleted() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut g = graces.live().await;
    g.open("notes/a.typ").await;
    let (doc_id, offline) =
        g.leave_and_edit("notes/a.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    session.remove("notes/a.typ").await.ok();

    let mut g = graces.live().await;
    g.reopen("notes/a.typ", offline, &doc_id).await;
    assert!(g.closed.contains("notes/a.typ"));
    // Her browser still holds what she typed, to show her.
    assert_eq!(g.text("notes/a.typ"), "A\nTyped on the train.\n");
    g.listen(Duration::from_secs(3)).await;
    assert_eq!(session.files().await, ["main.typ"]);
}

/// While Grace is disconnected, Ada's browser claims Grace's cursor. Grace's
/// still shows up when she is back, and under her own name.
#[tokio::test]
async fn nobody_can_take_over_a_cursor_while_its_person_is_away() {
    use support::live::awareness;
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut a = session.live().await;
    a.open("main.typ").await;
    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.send_awareness("main.typ", &awareness(7, 1, "{}")).await;
    assert!(a.until(|a| !a.awareness.is_empty()).await);
    drop(g);
    let gone = |a: &support::live::Live| a.awareness.last().unwrap().1.ends_with(b"null");
    assert!(a.until(gone).await, "Grace's cursor stayed");
    a.send_awareness("main.typ", &awareness(7, 9, "{}")).await;
    a.ping().await;
    assert!(a.until(|a| a.pongs > 0).await);

    let seen = a.awareness.len();
    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.send_awareness("main.typ", &awareness(7, 3, r#"{"user":{"name":"Ada"}}"#))
        .await;
    assert!(
        a.until(|a| a.awareness.len() > seen).await,
        "Grace's cursor never came back"
    );
    let (_, update) = a.awareness.last().unwrap();
    let update = String::from_utf8_lossy(update).to_lowercase();
    assert!(
        update.contains("grace") && !update.contains("ada"),
        "{update}"
    );
}

/// Grace's network drops packets without closing anything. The server notices
/// she has gone quiet and takes her cursor away; Ada, whose browser keeps
/// sending heartbeats, stays.
#[tokio::test]
async fn someone_who_goes_silent_is_taken_to_be_gone() {
    let app = App::start_with(&[("LIVE_TIMEOUT_SECS", "2")]).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut a = session.live().await;
    a.open("main.typ").await;
    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.send_awareness(
        "main.typ",
        &support::live::awareness(7, 1, r#"{"user":"grace"}"#),
    )
    .await;
    assert!(
        a.until(|a| !a.awareness.is_empty()).await,
        "Ada never saw Grace's cursor"
    );
    let seen = a.awareness.len();

    // Grace says nothing more; Ada's browser keeps its heartbeat going.
    for _ in 0..8 {
        a.ping().await;
        a.listen(Duration::from_millis(500)).await;
    }
    assert!(a.pongs >= 7, "heartbeats went unanswered");
    assert!(
        a.awareness.len() > seen,
        "Grace's cursor was never taken away"
    );
    let (_, removal) = a.awareness.last().unwrap();
    assert!(
        removal.ends_with(b"null"),
        "the last cursor update should remove Grace"
    );
    assert!(g.ended().await, "the server kept a silent connection");
    // Ada is still connected and editing.
    a.append("main.typ", "Still here.\n").await;
    session
        .saved("main.typ", "= Title\n\nFirst line.\nStill here.\n")
        .await;
}

/// Ada commits while main has a push the session hasn't picked up, so the
/// commit merges it in. Grace, in the same file, keeps her place.
#[tokio::test]
async fn a_commit_that_merges_a_push_leaves_cursors_where_they_were() {
    // No polling: the push is first seen by the commit itself.
    let app = App::start_with(&[("SYNC_INTERVAL_SECS", "3600")]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let mut a = session.live().await;
    a.open("main.typ").await;
    let mut g = graces.live().await;
    g.open("main.typ").await;

    a.append("main.typ", "Ada's line.\n").await;
    g.shows("main.typ", "= Title\n\nFirst line.\nAda's line.\n")
        .await;
    let cursor = g.cursor_after("main.typ", "First line.");
    remote.push(
        "Retitle",
        &[("main.typ", "= A much longer title\n\nFirst line.\n")],
    );

    session.commit("Add a line").await.ok();
    let merged = "= A much longer title\n\nFirst line.\nAda's line.\n";
    assert_eq!(remote.read("main.typ").unwrap(), merged);
    g.shows("main.typ", merged).await;

    let at = g.resolve("main.typ", &cursor);
    g.insert("main.typ", at, " Grace was here.").await;
    let after = "= A much longer title\n\nFirst line. Grace was here.\nAda's line.\n";
    a.shows("main.typ", after).await;
    session.saved("main.typ", after).await;
}

/// The same as the restart case, without one: everyone leaves, so the server
/// lets go of the documents; a commit happens; Grace's offline text survives.
#[tokio::test]
async fn text_typed_offline_survives_everyone_leaving_and_a_commit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.append("main.typ", "Sent before the train.\n").await;
    session
        .saved(
            "main.typ",
            "= Title\n\nFirst line.\nSent before the train.\n",
        )
        .await;
    let (doc_id, offline) =
        g.leave_and_edit("main.typ", |t, txn| t.push(txn, "Typed on the train.\n"));

    // Nobody is connected now. Ada comes, edits another file, commits and leaves.
    let mut a = session.live().await;
    a.open("notes/a.typ").await;
    a.append("notes/a.typ", "More.\n").await;
    session.saved("notes/a.typ", "A\nMore.\n").await;
    session.commit("Notes").await.ok();
    assert_eq!(
        remote.read("main.typ").unwrap(),
        "= Title\n\nFirst line.\nSent before the train.\n"
    );
    a.vanish();
    tokio::time::sleep(Duration::from_secs(1)).await;

    let mut g = graces.live().await;
    g.reopen("main.typ", offline, &doc_id).await;
    assert_eq!(g.doc_id("main.typ").unwrap(), doc_id);
    let full = "= Title\n\nFirst line.\nSent before the train.\nTyped on the train.\n";
    assert_eq!(g.text("main.typ"), full);
    session.saved("main.typ", full).await;
    session.commit("From the train").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), full);
}

/// Ada types fast enough to log 200 edits before an autosave is due, and the
/// server crashes right after. None of it is lost, in git or in her editor.
#[tokio::test]
async fn a_crash_after_a_burst_of_typing_loses_none_of_it() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    let doc_id = a.doc_id("main.typ").unwrap().to_vec();
    for _ in 0..200 {
        a.append("main.typ", "x").await;
    }
    let typed = format!("= Title\n\nFirst line.\n{}", "x".repeat(200));
    // Everything has arrived: someone opening the file now sees it.
    let mut b = session.live().await;
    b.open("main.typ").await;
    b.shows("main.typ", &typed).await;

    let held = a.take("main.typ");
    app.restart().await;
    let mut a = session.live().await;
    a.reopen("main.typ", held, &doc_id).await;
    a.listen(Duration::from_secs(1)).await;
    assert_eq!(a.text("main.typ"), typed);
    session.saved("main.typ", &typed).await;
}

/// A crash while git writes a session's autosave leaves git's lock file.
/// Saving goes on after the restart all the same.
#[tokio::test]
async fn a_crash_in_the_middle_of_an_autosave_does_not_stop_saving() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "one").await;
    session
        .saved("main.typ", "= Title\n\nFirst line.\none")
        .await;

    app.crash();
    lock_open_commits(&app);
    // Clones that a crash cut short, which must not get in the way either.
    for i in 0..5 {
        std::fs::create_dir(app.path().join(format!("data/repos/{i}.git"))).unwrap();
    }
    app.restart().await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", " two").await;
    session
        .saved("main.typ", "= Title\n\nFirst line.\none two")
        .await;
}

/// Git can't be written to when the session is first opened after a crash.
/// What was typed before is saved once it can, without another edit.
#[tokio::test]
async fn edits_from_before_a_crash_are_saved_once_git_can_be_written_again() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "one").await;
    let typed = "= Title\n\nFirst line.\none";
    // Everything has arrived: someone opening the file now sees it.
    let mut b = session.live().await;
    b.open("main.typ").await;
    b.shows("main.typ", typed).await;

    app.restart().await;
    let unblock = block_open_commits(&app);
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.shows("main.typ", typed).await;
    assert!(app.log().contains("recovering live edits"), "{}", app.log());
    unblock();
    session.saved("main.typ", typed).await;
}

/// Postgres fails when the session is first opened after a crash. What was
/// typed before is saved once it answers, without another edit.
#[tokio::test]
async fn edits_from_before_a_crash_are_saved_once_postgres_can_be_read_again() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "one").await;
    let typed = "= Title\n\nFirst line.\none";
    // Everything has arrived: someone opening the file now sees it.
    let mut b = session.live().await;
    b.open("main.typ").await;
    b.shows("main.typ", typed).await;

    app.restart().await;
    app.refuse_edits().await;
    let _a = session.live().await;
    let failed = support::eventually(async || app.log().contains("recovering live edits")).await;
    assert!(failed, "{}", app.log());
    app.accept_edits().await;
    session.saved("main.typ", typed).await;
}

/// Leaves a lock on the ref of every open commit, as git does while writing it.
fn lock_open_commits(app: &App) {
    let mut count = 0;
    for repo in std::fs::read_dir(app.path().join("data/repos")).unwrap() {
        let sessions = repo.unwrap().path().join("refs/editor/open");
        for session in std::fs::read_dir(sessions).unwrap() {
            for entry in std::fs::read_dir(session.unwrap().path()).unwrap() {
                std::fs::write(entry.unwrap().path().with_extension("lock"), "").unwrap();
                count += 1;
            }
        }
    }
    assert!(count > 0);
}

/// Puts a file where the refs of open commits go, so that git can't make one.
/// Returns what undoes it.
fn block_open_commits(app: &App) -> impl FnOnce() + use<> {
    let mut blocked = Vec::new();
    for repo in std::fs::read_dir(app.path().join("data/repos")).unwrap() {
        let refs = repo.unwrap().path().join("refs/editor/open");
        let away = refs.with_file_name("away");
        std::fs::rename(&refs, &away).unwrap();
        std::fs::write(&refs, "").unwrap();
        blocked.push((refs, away));
    }
    assert!(!blocked.is_empty());
    move || {
        for (refs, away) in blocked {
            std::fs::remove_file(&refs).unwrap();
            std::fs::rename(away, refs).unwrap();
        }
    }
}

/// Names come from Discord, where anything goes; git allows less. One
/// person's name must not stop saving for everyone in the session.
#[tokio::test]
async fn a_name_git_refuses_does_not_stop_saving() {
    let app = App::start().await;
    app.idp.person("ada <3", &[STAFF]);
    let remote = app
        .workspace("w", &[("a.typ", "a\n"), ("b.typ", "b\n")])
        .await;
    let ada = app.sign_in("ada <3").await;
    let grace = app.staff("grace").await;
    let adas = ada.start_session("w").await;
    let graces = grace.session("w", &adas.id);

    let mut live = adas.live().await;
    live.open("a.typ").await;
    live.append("a.typ", "ada was here\n").await;
    adas.saved("a.typ", "a\nada was here\n").await;
    adas.write("new.typ", "new\n").await.ok();
    let mut live = graces.live().await;
    live.open("b.typ").await;
    live.append("b.typ", "so was grace\n").await;
    graces.commit("Edit together").await.ok();

    let commit = &remote.log()[0];
    assert_eq!(commit.author, "Grace");
    assert!(
        commit
            .message
            .contains("Co-authored-by: Ada 3 <ada 3@example.org>"),
        "{}",
        commit.message
    );
    adas.write("mine.typ", "mine\n").await.ok();
    adas.commit("Mine").await.ok();
    assert_eq!(remote.log()[0].author, "Ada 3");
}

/// Everyone sees who is here and which file each person has open, until they leave.
#[tokio::test]
async fn people_see_who_is_here_and_what_they_have_open() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    let mut g = grace.session("docs", &session.id).live().await;
    let paths = |live: &support::live::Live| -> Vec<Vec<String>> {
        live.here().into_iter().map(|(_, paths)| paths).collect()
    };

    let none = Vec::<String>::new;
    assert!(a.until(|a| paths(a) == [none(), none()]).await);
    a.look_at(Some("main.typ")).await;
    g.look_at(Some("notes/a.typ")).await;
    assert!(
        a.until(|a| paths(a) == [["main.typ"], ["notes/a.typ"]])
            .await
    );

    // Another tab counts as the same person.
    let mut tab = session.live().await;
    tab.look_at(Some("notes/a.typ")).await;
    let both = vec!["main.typ".to_owned(), "notes/a.typ".to_owned()];
    let theirs = vec!["notes/a.typ".to_owned()];
    assert!(
        g.until(|g| paths(g) == [both.clone(), theirs.clone()])
            .await
    );

    // What can't be a file's path isn't passed on.
    tab.look_at(Some(&"x".repeat(2000))).await;
    assert!(
        g.until(|g| paths(g) == [vec!["main.typ".to_owned()], theirs.clone()])
            .await
    );

    drop(tab);
    g.look_at(None).await;
    assert!(
        a.until(|a| paths(a) == [vec!["main.typ".to_owned()], none()])
            .await
    );
    drop(g);
    assert!(a.until(|a| paths(a) == [["main.typ"]]).await);
}
