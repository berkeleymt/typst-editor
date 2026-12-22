//! Two people editing one session.

mod support;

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
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;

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

/// Grace types while disconnected, the server restarts, and Ada commits a
/// different file. Grace's text must still be hers when she reconnects.
#[tokio::test]
async fn text_typed_offline_survives_a_restart_and_someone_elses_commit() {
    let mut app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    let mut g = graces.live().await;
    g.open("main.typ").await;
    let before = g.doc_id("main.typ").unwrap().to_vec();
    // Her connection drops; she keeps typing into her browser's copy.
    let mut offline = g.take("main.typ");
    g.vanish();
    support::live::edit(&mut offline, |t, txn| t.push(txn, "Typed on the train.\n"));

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

/// While Grace is offline, someone pushes a change to the file she is typing
/// in. Nobody has it open on the server at that moment. When she reconnects
/// she gets their change and keeps her own.
#[tokio::test]
async fn text_typed_offline_merges_with_a_push_made_meanwhile() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("grace", &[STAFF]);
    let grace = app.sign_in("grace").await;
    let session = grace.start_session("docs").await;

    let mut g = session.live().await;
    g.open("main.typ").await;
    let before = g.doc_id("main.typ").unwrap().to_vec();
    let mut offline = g.take("main.typ");
    g.vanish();
    support::live::edit(&mut offline, |t, txn| t.push(txn, "Typed on the train.\n"));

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

/// A push changes the file Ada has open. Her cursor stays where it was: what
/// she types next lands where she was typing, not at the top of the file.
#[tokio::test]
async fn a_push_to_the_open_file_changes_only_what_differs() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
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
