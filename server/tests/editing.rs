//! Two people editing one session.

mod support;

use support::{App, STAFF};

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
