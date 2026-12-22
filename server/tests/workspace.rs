//! One workspace: its single editing session, committing some of its files,
//! and browsing the default branch without a session.

mod support;

use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{App, STAFF, names};

const FILES: &[(&str, &str)] = &[
    (
        "main.typ",
        "#import \"lib/style.typ\": title\n#title[Handbook]\n\nWelcome.\n",
    ),
    ("lib/style.typ", "#let title(body) = text(20pt, body)\n"),
    ("notes.typ", "Notes.\n"),
];

#[tokio::test]
async fn pressing_edit_puts_everyone_in_the_same_session() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let mut people = Vec::new();
    for name in ["ada", "grace", "edsger", "barbara", "alan", "margaret"] {
        app.idp.person(name, &[STAFF]);
        people.push(app.sign_in(name).await);
    }

    // All six press Edit at the same moment.
    let presses = people
        .iter()
        .map(|p| p.post("/api/w/docs/sessions", json!({})));
    let answers: Vec<Value> = futures_util::future::join_all(presses)
        .await
        .into_iter()
        .map(|a| a.json())
        .collect();
    let id = answers[0]["id"].clone();
    assert!(answers.iter().all(|a| a["id"] == id), "{answers:?}");
    assert_eq!(answers.iter().filter(|a| a["created"] == true).count(), 1);
    let view = people[0].get("/api/w/docs").await.json();
    assert_eq!(view["sessions"].as_array().unwrap().len(), 1);

    // Committing doesn't end it: Edit afterwards joins the same session.
    let session = people[0].session("docs", id.as_str().unwrap());
    session.write("notes.typ", "Notes, edited.\n").await.ok();
    session.commit("Edit the notes").await.ok();
    let again = people[1]
        .post("/api/w/docs/sessions", json!({}))
        .await
        .json();
    assert_eq!(again, json!({ "id": id, "created": false }));

    // Once it is discarded, the next Edit starts a new one.
    people[0]
        .delete(&session.path)
        .await
        .expect(StatusCode::NO_CONTENT);
    let next = people[2]
        .post("/api/w/docs/sessions", json!({}))
        .await
        .json();
    assert_eq!(next["created"], true);
    assert_ne!(next["id"], id);
}

#[tokio::test]
async fn committing_chosen_files_leaves_the_rest_in_the_session() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let commit = format!("{}/commit", session.path);

    // Grace has a file open that won't be part of the commit.
    let mut g = graces.live().await;
    g.open("notes.typ").await;
    g.append("notes.typ", "Grace's unfinished thought.\n").await;
    session
        .saved("notes.typ", "Notes.\nGrace's unfinished thought.\n")
        .await;
    session.write("main.typ", "Rewritten.\n").await.ok();
    session.write("new.typ", "New.\n").await.ok();
    session.remove("lib/style.typ").await.ok();
    assert_eq!(
        names(&session.view().await["changes"]),
        ["lib/style.typ", "main.typ", "new.typ", "notes.typ"]
    );

    // Not a changed file, or no files at all: nothing is committed.
    let before = remote.head();
    for paths in [json!(["main.typ", "nonexistent.typ"]), json!([])] {
        ada.post(&commit, json!({ "message": "x", "paths": paths }))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    assert_eq!(remote.head(), before);

    // An edit, an added file and a deleted one; Grace's file stays behind.
    let body = json!({ "message": "Rework", "paths": ["main.typ", "new.typ", "lib/style.typ"] });
    assert!(ada.post(&commit, body).await.json()["commit"].is_string());
    assert_eq!(remote.read("main.typ").unwrap(), "Rewritten.\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
    assert_eq!(remote.read("lib/style.typ"), None);
    assert_eq!(remote.read("notes.typ").unwrap(), "Notes.\n");
    assert_eq!(remote.log()[0].message.lines().next(), Some("Rework"));
    assert_eq!(remote.refs(), ["refs/heads/main"]);

    // The session still holds the rest, and Grace carries on in it undisturbed.
    assert_eq!(names(&session.view().await["changes"]), ["notes.typ"]);
    assert_eq!(session.view().await["conflicts"], json!([]));
    g.append("notes.typ", "Finished.\n").await;
    let notes = "Notes.\nGrace's unfinished thought.\nFinished.\n";
    session.saved("notes.typ", notes).await;

    // A push to a committed file reaches the session; the uncommitted one is kept.
    remote.push("Outside", &[("main.typ", "Rewritten outside.\n")]);
    session.saved("main.typ", "Rewritten outside.\n").await;
    assert_eq!(session.read("notes.typ").await.text(), notes);

    // Later the rest is committed, crediting Grace, and nothing is left.
    assert!(
        ada.post(&commit, json!({ "message": "Notes" }))
            .await
            .json()["commit"]
            .is_string()
    );
    assert_eq!(remote.read("notes.typ").unwrap(), notes);
    assert!(remote.log()[0].message.contains("Co-authored-by: Grace"));
    assert_eq!(session.view().await["changes"], json!([]));
    assert_eq!(
        ada.post(&commit, json!({})).await.json()["commit"],
        Value::Null
    );
}

#[tokio::test]
async fn main_can_be_browsed_without_a_session() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    app.idp.person("stranger", &[]);
    let reader = app.sign_in("reader").await;

    let main = reader.get("/api/w/docs/main").await.json();
    assert_eq!(
        names(&main["files"]),
        ["lib/style.typ", "main.typ", "notes.typ"]
    );
    assert_eq!(main["commit"], remote.head().to_string());
    let file = format!(
        "/api/w/docs/history/{}/files/notes.typ",
        main["commit"].as_str().unwrap()
    );
    assert_eq!(reader.get(&file).await.text(), "Notes.\n");

    let hits = reader.get("/api/w/docs/main/search?q=welcome").await.json();
    assert_eq!(hits[0]["path"], "main.typ");
    assert_eq!(hits[0]["line"], 4);

    let history = reader
        .get("/api/w/docs/history?path=notes.typ")
        .await
        .json();
    assert_eq!(history[0]["summary"], "Initial files");

    let pdf = reader.get("/api/w/docs/main/pdf?main=main.typ").await.ok();
    assert!(pdf.body.starts_with(b"%PDF"));
    // A click on the title in the preview leads to its source.
    let place = json!({ "main": "main.typ", "path": "main.typ", "line": 4, "column": 1 });
    let page = reader
        .post("/api/w/docs/main/jump/page", place)
        .await
        .json();
    assert_eq!(page["page"], 1);

    // A push made with nobody editing shows up when the files are listed again.
    remote.push("Add a file", &[("added.typ", "Added.\n")]);
    let main = reader.get("/api/w/docs/main").await.json();
    assert_eq!(
        names(&main["files"]),
        ["added.typ", "lib/style.typ", "main.typ", "notes.typ"]
    );
    assert_eq!(
        reader.get("/api/w/docs/main/search?q=added.").await.json()[0]["path"],
        "added.typ"
    );

    // Browsing needed no session and made none; a reader can't start one.
    assert_eq!(
        reader.get("/api/w/docs").await.json()["sessions"],
        json!([])
    );
    reader
        .post("/api/w/docs/sessions", json!({}))
        .await
        .expect(StatusCode::FORBIDDEN);
    // Someone with no access to the workspace sees none of it.
    let stranger = app.sign_in("stranger").await;
    for path in [
        "/api/w/docs/main",
        "/api/w/docs/main/search?q=a",
        "/api/w/docs/main/pdf?main=main.typ",
    ] {
        let status = stranger.get(path).await.status;
        assert!(
            status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN,
            "{path}: {status}"
        );
    }
    app.anonymous()
        .get("/api/w/docs/main")
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

/// Main changed a file the session also changed. Committing other files goes
/// through; the clash only stops a commit that includes that file.
#[tokio::test]
async fn a_conflict_in_a_file_left_out_does_not_block_the_commit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let commit = format!("{}/commit", session.path);

    session.write("notes.typ", "Ada's notes.\n").await.ok();
    session
        .write("lib/style.typ", "#let title(body) = text(30pt, body)\n")
        .await
        .ok();
    remote.push("Outside", &[("notes.typ", "Main's notes.\n")]);
    assert!(
        support::eventually(async || session.view().await["conflicts"] != json!([])).await,
        "the conflict never showed up"
    );

    ada.post(&commit, json!({ "message": "All" }))
        .await
        .expect(StatusCode::CONFLICT);
    let with_it = json!({ "message": "Notes", "paths": ["notes.typ"] });
    ada.post(&commit, with_it)
        .await
        .expect(StatusCode::CONFLICT);

    let without = json!({ "message": "Bigger title", "paths": ["lib/style.typ"] });
    assert!(ada.post(&commit, without).await.json()["commit"].is_string());
    assert_eq!(
        remote.read("lib/style.typ").unwrap(),
        "#let title(body) = text(30pt, body)\n"
    );
    assert_eq!(remote.read("notes.typ").unwrap(), "Main's notes.\n");

    // The clash is still there to settle, with Ada's version intact.
    let view = session.view().await;
    assert_eq!(names(&view["changes"]), ["notes.typ"]);
    assert_eq!(view["conflicts"][0]["path"], "notes.typ");
    assert_eq!(view["conflicts"][0]["mine"], "Ada's notes.\n");
    assert_eq!(view["conflicts"][0]["theirs"], "Main's notes.\n");
    session.resolve("notes.typ", "mine").await.ok();
    ada.post(&commit, json!({ "message": "Notes" })).await.ok();
    assert_eq!(remote.read("notes.typ").unwrap(), "Ada's notes.\n");
}

/// Instead of discarding the whole shared session, people drop one file's
/// uncommitted changes. What is dropped can be put back.
#[tokio::test]
async fn one_files_changes_can_be_discarded_and_recovered() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let discard = format!("{}/discard", session.path);

    // An edited file (which Grace has open), an added one, a deleted one, and one left alone.
    let mut g = graces.live().await;
    g.open("notes.typ").await;
    g.append("notes.typ", "Grace's draft.\n").await;
    session.saved("notes.typ", "Notes.\nGrace's draft.\n").await;
    session.write("new.typ", "New.\n").await.ok();
    session.remove("lib/style.typ").await.ok();
    session.write("main.typ", "Kept change.\n").await.ok();
    // Main has moved on in the edited file meanwhile.
    remote.push("Outside", &[("notes.typ", "Main's notes.\n")]);
    assert!(support::eventually(async || session.view().await["conflicts"] != json!([])).await);

    // Edited: back to main's version as it is now, for everyone, and Grace is told.
    let answer = ada
        .post(&discard, json!({ "path": "notes.typ" }))
        .await
        .json();
    assert_eq!(answer["discarded"], true);
    g.shows("notes.typ", "Main's notes.\n").await;
    assert!(
        g.until(|g| !g.notices.is_empty()).await,
        "Grace was never told"
    );
    assert_eq!(g.notices[0]["type"], "discarded");
    assert_eq!(g.notices[0]["path"], "notes.typ");
    assert_eq!(g.notices[0]["by"]["name"], "Ada");
    assert_eq!(g.notices[0]["saved"], answer["saved"]);
    let saved = format!(
        "{}/saved/{}",
        session.path,
        answer["saved"].as_str().unwrap()
    );
    assert_eq!(grace.get(&saved).await.text(), "Notes.\nGrace's draft.\n");

    // Added: gone, but kept. Deleted: back, with nothing to keep.
    let added = ada
        .post(&discard, json!({ "path": "new.typ" }))
        .await
        .json();
    assert!(added["saved"].is_string());
    let deleted = ada
        .post(&discard, json!({ "path": "lib/style.typ" }))
        .await
        .json();
    assert_eq!(deleted, json!({ "discarded": true, "saved": null }));
    assert_eq!(
        session.files().await,
        ["lib/style.typ", "main.typ", "notes.typ"]
    );
    assert_eq!(session.read("lib/style.typ").await.text(), FILES[1].1);

    // Only the file left alone is still a change, and nothing conflicts.
    let view = session.view().await;
    assert_eq!(names(&view["changes"]), ["main.typ"]);
    assert_eq!(view["conflicts"], json!([]));
    // A file the session hasn't changed: nothing happens.
    let untouched = ada
        .post(&discard, json!({ "path": "notes.typ" }))
        .await
        .json();
    assert_eq!(untouched, json!({ "discarded": false, "saved": null }));

    // Grace gets her draft and the added file back from what was saved.
    let restore = format!("{}/restore", graces.path);
    grace
        .post(
            &restore,
            json!({ "path": "notes.typ", "saved": answer["saved"] }),
        )
        .await
        .ok();
    grace
        .post(
            &restore,
            json!({ "path": "new.typ", "saved": added["saved"] }),
        )
        .await
        .ok();
    g.shows("notes.typ", "Notes.\nGrace's draft.\n").await;
    assert_eq!(session.read("new.typ").await.text(), "New.\n");

    session.commit("Everything").await.ok();
    assert_eq!(
        remote.read("notes.typ").unwrap(),
        "Notes.\nGrace's draft.\n"
    );
    assert_eq!(remote.read("main.typ").unwrap(), "Kept change.\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
    assert!(remote.read("lib/style.typ").is_some());
}
