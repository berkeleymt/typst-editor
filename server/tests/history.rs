//! Looking at old versions and putting one back.

mod support;

use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{App, STAFF};

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n\nFirst line.\n")];

/// Grace is typing when Ada restores an older version of the file. Ada is
/// warned first; when she goes ahead, Grace is told, and what Grace wrote is
/// kept and can be put back.
#[tokio::test]
async fn restoring_an_old_version_keeps_what_it_replaces() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let original = remote.head().to_string();
    let restore = format!("{}/restore", session.path);
    let edits = format!("{}/edits?path=main.typ", session.path);

    let mut a = session.live().await;
    a.open("main.typ").await;
    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.append("main.typ", "Grace's earlier text.\n").await;
    a.shows(
        "main.typ",
        "= Title\n\nFirst line.\nGrace's earlier text.\n",
    )
    .await;

    // Ada opens the old version; the page notes the time.
    let opened = ada.get(&edits).await.json();
    assert_eq!(opened["editors"][0]["name"], "Grace");
    // Grace keeps typing while Ada looks at it.
    g.append("main.typ", "Grace's newest text.\n").await;
    let full = "= Title\n\nFirst line.\nGrace's earlier text.\nGrace's newest text.\n";
    a.shows("main.typ", full).await;

    let body = json!({ "path": "main.typ", "commit": original, "as_of": opened["as_of"] });
    let warned = ada
        .post(&restore, body.clone())
        .await
        .expect(StatusCode::CONFLICT);
    let warned: Value = serde_json::from_slice(&warned.body).unwrap();
    assert_eq!(warned["edited_by"][0]["name"], "Grace");
    assert_eq!(
        a.text("main.typ"),
        full,
        "a refused restore changed the file"
    );

    // Warned, she restores anyway.
    let mut forced = body.clone();
    forced["force"] = json!(true);
    let saved = ada.post(&restore, forced).await.json()["saved"].clone();
    assert!(saved.is_string());
    a.shows("main.typ", "= Title\n\nFirst line.\n").await;
    g.shows("main.typ", "= Title\n\nFirst line.\n").await;
    assert!(
        g.until(|g| !g.notices.is_empty()).await,
        "Grace was never told"
    );
    assert_eq!(g.notices[0]["type"], "restored");
    assert_eq!(g.notices[0]["path"], "main.typ");
    assert_eq!(g.notices[0]["by"]["name"], "Ada");
    assert_eq!(g.notices[0]["saved"], saved);

    // What it replaced is listed, with all of Grace's text, for anyone in the session.
    let list = grace
        .get(&format!("{}/saved?path=main.typ", graces.path))
        .await
        .json();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], saved);
    assert_eq!(list[0]["replaced_by"], "Ada");
    let kept = grace
        .get(&format!(
            "{}/saved/{}",
            graces.path,
            saved.as_str().unwrap()
        ))
        .await;
    assert_eq!(kept.text(), full);

    // Grace puts her text back; that in turn keeps what it replaces.
    let back = grace
        .post(
            &format!("{}/restore", graces.path),
            json!({ "path": "main.typ", "saved": saved }),
        )
        .await
        .json();
    assert!(back["saved"].is_string());
    a.shows("main.typ", full).await;
    session.saved("main.typ", full).await;
    let list = ada.get(&format!("{}/saved", session.path)).await.json();
    assert_eq!(list.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn restoring_goes_ahead_unwarned_when_nobody_else_has_edited() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("viewer", &[]);
    app.set_role("docs", "user", "viewer", "view").await;
    let ada = app.sign_in("ada").await;
    let viewer = app.sign_in("viewer").await;
    let session = ada.start_session("docs").await;
    let original = remote.head().to_string();
    let restore = format!("{}/restore", session.path);

    // Only Ada's own edits since she opened the version.
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "Ada's draft.\n").await;
    let opened = ada
        .get(&format!("{}/edits?path=main.typ", session.path))
        .await
        .json();
    a.append("main.typ", "More of it.\n").await;
    session
        .saved(
            "main.typ",
            "= Title\n\nFirst line.\nAda's draft.\nMore of it.\n",
        )
        .await;

    let body = json!({ "path": "main.typ", "commit": original, "as_of": opened["as_of"] });
    let saved = ada.post(&restore, body.clone()).await.json()["saved"].clone();
    assert!(saved.is_string());
    a.shows("main.typ", "= Title\n\nFirst line.\n").await;
    // Restoring what is already there changes and saves nothing.
    assert_eq!(ada.post(&restore, body).await.json()["saved"], Value::Null);

    // Not a version of this repository, not both sources, and not for someone who can only view.
    let unknown =
        json!({ "path": "main.typ", "commit": "0123456789012345678901234567890123456789" });
    ada.post(&restore, unknown)
        .await
        .expect(StatusCode::NOT_FOUND);
    ada.post(&restore, json!({ "path": "main.typ" }))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let theirs = json!({ "path": "main.typ", "commit": original });
    viewer
        .post(&restore, theirs)
        .await
        .expect(StatusCode::FORBIDDEN);
    viewer.get(&format!("{}/saved", session.path)).await.ok();
}
