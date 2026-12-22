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

async fn merged(
    session: &Session<'_>,
    path: &str,
    text: &str,
    theirs_version: &Value,
) -> support::Answer {
    let body = json!({ "path": path, "text": text, "theirs_version": theirs_version });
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
        .expect(StatusCode::NO_CONTENT);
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
    .expect(StatusCode::NO_CONTENT);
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

    session
        .resolve("other.typ", "theirs")
        .await
        .expect(StatusCode::NO_CONTENT);
    session
        .resolve("logo.png", "mine")
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(session.view().await["conflicts"], json!([]));
    session.commit("Ada's logo").await.ok();
    assert_eq!(remote.read("other.typ").unwrap(), "Other, edited.\n");
    assert_eq!(
        remote.read_bytes("logo.png").unwrap(),
        [0xff, 0xd8, 0x00, 0x01]
    );
}
