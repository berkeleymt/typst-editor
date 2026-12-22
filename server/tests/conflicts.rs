//! A file changed both in a session and on the default branch.

mod support;

use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{App, STAFF, Session};

const FILES: &[(&str, &str)] = &[
    ("main.typ", "= Title\n\nOne.\n\nTwo.\n"),
    ("other.typ", "Other.\n"),
    ("logo.png", "not really a picture"),
];

/// Waits for the session to show a conflict on `path`.
async fn conflict(session: &Session<'_>, path: &str) -> Value {
    let mut found = Value::Null;
    let reached = support::eventually(async || {
        let view = session.view().await;
        let conflicts = view["conflicts"].as_array().unwrap();
        found = conflicts
            .iter()
            .find(|c| c["path"] == path)
            .cloned()
            .unwrap_or(Value::Null);
        !found.is_null()
    })
    .await;
    assert!(reached, "{path} never showed up as a conflict");
    found
}

/// Settles `path` with merged text, made from the session's text as it is now.
async fn merged(
    session: &Session<'_>,
    path: &str,
    text: &str,
    theirs_version: &Value,
) -> support::Answer {
    let mine_version = conflict(session, path).await["mine_version"].clone();
    let body = json!({
        "path": path,
        "text": text,
        "theirs_version": theirs_version,
        "mine_version": mine_version,
    });
    session
        .person
        .post(&format!("{}/resolve", session.path), body)
        .await
}

#[tokio::test]
async fn a_conflict_comes_with_the_original_and_is_settled_with_merged_text() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;

    session
        .write("main.typ", "= Title\n\nOne, says Ada.\n\nTwo.\n")
        .await
        .ok();
    remote.push(
        "Reword",
        &[("main.typ", "= Title\n\nOne, says main.\n\nTwo.\n")],
    );

    let c = conflict(&session, "main.typ").await;
    assert_eq!(c["base"], "= Title\n\nOne.\n\nTwo.\n");
    assert_eq!(c["mine"], "= Title\n\nOne, says Ada.\n\nTwo.\n");
    assert_eq!(c["theirs"], "= Title\n\nOne, says main.\n\nTwo.\n");
    assert!(c["theirs_version"].is_string());
    session
        .commit("Ada's wording")
        .await
        .expect(StatusCode::CONFLICT);

    // Someone with the file open sees the merged text arrive.
    let mut live = session.live().await;
    live.open("main.typ").await;
    let text = "= Title\n\nOne, say Ada and main.\n\nTwo.\n";
    merged(&session, "main.typ", text, &c["theirs_version"])
        .await
        .ok();
    live.shows("main.typ", text).await;
    assert_eq!(session.read("main.typ").await.text(), text);
    assert_eq!(session.view().await["conflicts"], json!([]));

    session.commit("Both wordings").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), text);
    assert_eq!(
        remote.log()[0].message.lines().next(),
        Some("Both wordings")
    );
}

#[tokio::test]
async fn merged_text_is_refused_once_main_has_changed_again() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;

    session
        .write("main.typ", "= Ada's title\n\nOne.\n\nTwo.\n")
        .await
        .ok();
    remote.push(
        "Retitle",
        &[("main.typ", "= Main's title\n\nOne.\n\nTwo.\n")],
    );
    let first = conflict(&session, "main.typ").await;

    // While Ada is merging, main moves again.
    remote.push(
        "Retitle again",
        &[("main.typ", "= Main's second title\n\nOne.\n\nTwo.\n")],
    );
    let mut second = Value::Null;
    assert!(
        support::eventually(async || {
            second = conflict(&session, "main.typ").await;
            second["theirs"] == "= Main's second title\n\nOne.\n\nTwo.\n"
        })
        .await
    );
    assert_ne!(first["theirs_version"], second["theirs_version"]);

    let refused = merged(&session, "main.typ", "= Merged\n", &first["theirs_version"])
        .await
        .expect(StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&refused.body).unwrap()["stale"],
        true
    );
    // Nothing changed: her version and the conflict are as they were.
    assert_eq!(
        session.read("main.typ").await.text(),
        "= Ada's title\n\nOne.\n\nTwo.\n"
    );
    assert_eq!(
        conflict(&session, "main.typ").await["theirs_version"],
        second["theirs_version"]
    );

    merged(
        &session,
        "main.typ",
        "= Merged\n\nOne.\n\nTwo.\n",
        &second["theirs_version"],
    )
    .await
    .ok();
    session.commit("Merged title").await.ok();
    assert_eq!(
        remote.read("main.typ").unwrap(),
        "= Merged\n\nOne.\n\nTwo.\n"
    );
}

#[tokio::test]
async fn deleted_files_and_images_are_settled_by_keeping_one_side() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;

    // Ada deletes a file main edits, and replaces an image main replaces too.
    session.remove("other.typ").await.ok();
    session
        .write("logo.png", vec![0xff, 0xd8, 0x00, 0x01])
        .await
        .ok();
    remote.push("Edit both", &[("other.typ", "Other, edited.\n")]);
    remote.push_bytes("New logo", &[("logo.png", &[0xff, 0xd8, 0x00, 0x02])]);

    let deleted = conflict(&session, "other.typ").await;
    assert_eq!(deleted["base"], "Other.\n");
    assert_eq!(deleted["mine"], Value::Null);
    assert_eq!(deleted["theirs"], "Other, edited.\n");
    let image = conflict(&session, "logo.png").await;
    assert_eq!(image["mine"], Value::Null);
    assert_eq!(image["theirs"], Value::Null);
    assert!(image["theirs_version"].is_string());

    for c in [&deleted, &image] {
        let path = c["path"].as_str().unwrap();
        merged(&session, path, "text", &c["theirs_version"])
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    // Neither `keep` nor `text`, or both, is not a choice.
    let resolve = format!("{}/resolve", session.path);
    ada.post(&resolve, json!({ "path": "other.typ" }))
        .await
        .expect(StatusCode::BAD_REQUEST);
    ada.post(
        &resolve,
        json!({ "path": "other.typ", "keep": "mine", "text": "x", "theirs_version": "y" }),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);

    session.resolve("other.typ", "theirs").await.ok();
    session.resolve("logo.png", "mine").await.ok();
    assert_eq!(session.view().await["conflicts"], json!([]));
    session.commit("Ada's logo").await.ok();
    assert_eq!(remote.read("other.typ").unwrap(), "Other, edited.\n");
    assert_eq!(
        remote.read_bytes("logo.png").unwrap(),
        [0xff, 0xd8, 0x00, 0x01]
    );
}

/// Ada reads a conflict and works out a merge; Grace keeps typing in the file
/// meanwhile. Ada's merge was made without Grace's new text, so it is refused
/// instead of overwriting it, and whatever settling does replace is kept.
#[tokio::test]
async fn settling_a_conflict_never_drops_what_was_typed_meanwhile() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let resolve = format!("{}/resolve", session.path);
    let saved = async |id: &Value| {
        let path = format!("{}/saved/{}", session.path, id.as_str().unwrap());
        ada.get(&path).await.text()
    };

    let mut g = grace.session("docs", &session.id).live().await;
    g.open("other.typ").await;
    g.append("other.typ", "Grace's first line.\n").await;
    session
        .saved("other.typ", "Other.\nGrace's first line.\n")
        .await;
    remote.push("Outside", &[("other.typ", "Main's other.\n")]);
    let seen = conflict(&session, "other.typ").await;
    assert!(seen["mine_version"].is_string());

    // Grace types on while Ada is looking at the conflict.
    g.append("other.typ", "Grace's second line.\n").await;
    let now = "Other.\nGrace's first line.\nGrace's second line.\n";

    // Ada's merge, and her "take main's", were both decided on the old text: refused.
    let stale_merge = json!({
        "path": "other.typ",
        "text": "Main's other.\nGrace's first line.\n",
        "theirs_version": seen["theirs_version"],
        "mine_version": seen["mine_version"],
    });
    let refused = ada
        .post(&resolve, stale_merge)
        .await
        .expect(StatusCode::CONFLICT);
    let refused: Value = serde_json::from_slice(&refused.body).unwrap();
    assert_eq!(refused["stale"], true);
    let stale_keep =
        json!({ "path": "other.typ", "keep": "theirs", "mine_version": seen["mine_version"] });
    ada.post(&resolve, stale_keep)
        .await
        .expect(StatusCode::CONFLICT);
    // Merged text must say which text it was merged from.
    let unversioned = json!({
        "path": "other.typ", "text": "x", "theirs_version": seen["theirs_version"],
    });
    ada.post(&resolve, unversioned)
        .await
        .expect(StatusCode::BAD_REQUEST);
    g.shows("other.typ", now).await;
    session.saved("other.typ", now).await;

    // She reads it again and merges with everything in: accepted, and what
    // the merge replaced is kept.
    let seen = conflict(&session, "other.typ").await;
    assert_eq!(seen["mine"], now);
    let merge = "Main's other.\nGrace's first line.\nGrace's second line.\n";
    let body = json!({
        "path": "other.typ",
        "text": merge,
        "theirs_version": seen["theirs_version"],
        "mine_version": seen["mine_version"],
    });
    let done = ada.post(&resolve, body).await.ok().json();
    assert_eq!(saved(&done["saved"]).await, now);
    g.shows("other.typ", merge).await;

    // Taking main's version keeps what it replaces, too.
    g.append("other.typ", "Grace's third line.\n").await;
    session
        .saved("other.typ", &format!("{merge}Grace's third line.\n"))
        .await;
    remote.push("Outside again", &[("other.typ", "Main's other, again.\n")]);
    conflict(&session, "other.typ").await;
    let done = ada
        .post(&resolve, json!({ "path": "other.typ", "keep": "theirs" }))
        .await
        .ok()
        .json();
    assert_eq!(
        saved(&done["saved"]).await,
        format!("{merge}Grace's third line.\n")
    );
    g.shows("other.typ", "Main's other, again.\n").await;
    // Keeping the session's version replaces nothing.
    session.write("main.typ", "Ada's.\n").await.ok();
    remote.push("Outside, main.typ", &[("main.typ", "Main's.\n")]);
    conflict(&session, "main.typ").await;
    let done = ada
        .post(&resolve, json!({ "path": "main.typ", "keep": "mine" }))
        .await
        .ok()
        .json();
    assert_eq!(done["saved"], Value::Null);
}

/// The session and the default branch make the same change, and then the
/// default branch takes it back. The session has nothing of its own in that
/// file, so its later commits must not bring the change back.
#[tokio::test]
async fn a_revert_on_main_is_not_undone_by_a_session_that_made_the_same_change() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let commit = format!("{}/commit", session.path);
    let changes = async || support::names(&session.view().await["changes"]);

    // The same change in both places, main's arriving second.
    session.write("other.typ", "Same.\n").await.ok();
    remote.push("Same change", &[("other.typ", "Same.\n")]);
    // The same change again, but the session only matches main after a conflict.
    session.write("logo.png", "session's picture").await.ok();
    remote.push("New picture", &[("logo.png", "main's picture")]);
    conflict(&session, "logo.png").await;
    session.write("logo.png", "main's picture").await.ok();

    // Nothing to commit, and neither file counts as changed afterwards.
    assert_eq!(
        ada.post(&commit, json!({})).await.json()["commit"],
        Value::Null
    );
    assert_eq!(changes().await, Vec::<String>::new());

    // Main takes both back.
    remote.push(
        "Revert",
        &[
            ("other.typ", "Other.\n"),
            ("logo.png", "not really a picture"),
        ],
    );
    session.saved("other.typ", "Other.\n").await;
    session.saved("logo.png", "not really a picture").await;

    // Committing other work, a chosen file and then everything, leaves the revert alone.
    session.write("main.typ", "= New title\n").await.ok();
    session.write("new.typ", "New.\n").await.ok();
    let chosen = json!({ "message": "Title", "paths": ["main.typ"] });
    assert!(ada.post(&commit, chosen).await.json()["commit"].is_string());
    assert!(ada.post(&commit, json!({ "message": "Rest" })).await.json()["commit"].is_string());
    assert_eq!(remote.read("other.typ").unwrap(), "Other.\n");
    assert_eq!(remote.read("logo.png").unwrap(), "not really a picture");
    assert_eq!(remote.read("main.typ").unwrap(), "= New title\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
}
