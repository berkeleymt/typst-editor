//! Who a commit names as co-authors.

mod support;

use serde_json::json;
use support::{App, STAFF};

const FILES: &[(&str, &str)] = &[("a.typ", "A.\n"), ("b.typ", "B.\n")];

/// Git's own reading of a commit message's trailers, as `key: value` lines.
fn trailers(message: &str) -> Vec<String> {
    use std::io::Write;
    let mut git = std::process::Command::new("git")
        .args(["interpret-trailers", "--parse"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("git runs");
    let mut stdin = git.stdin.take().unwrap();
    stdin.write_all(message.as_bytes()).unwrap();
    drop(stdin);
    let out = git.wait_with_output().unwrap();
    let out = String::from_utf8(out.stdout).unwrap();
    out.lines().map(str::to_owned).collect()
}

fn co_authors(message: &str) -> Vec<String> {
    trailers(message)
        .into_iter()
        .filter_map(|line| line.strip_prefix("Co-authored-by: ").map(str::to_owned))
        .collect()
}

/// A commit credits the people who edited the files it takes, and nobody is
/// credited again for a file that was already committed.
#[tokio::test]
async fn a_commit_credits_only_those_who_edited_its_files() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let commit = format!("{}/commit", session.path);

    session.write("a.typ", "Ada's.\n").await.ok();
    graces.write("b.typ", "Grace's.\n").await.ok();

    // Ada commits her own file: Grace didn't touch it.
    let only = json!({ "message": "Only a", "paths": ["a.typ"] });
    ada.post(&commit, only).await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);

    // Ada commits Grace's file: Grace wrote it.
    let only = json!({ "message": "Only b", "paths": ["b.typ"] });
    ada.post(&commit, only).await.ok();
    let credited = co_authors(&remote.log()[0].message);
    assert_eq!(credited.len(), 1, "{credited:?}");
    assert!(credited[0].starts_with("Grace <"), "{credited:?}");

    // Grace's file is committed, so Ada's later work is Ada's alone.
    session.write("a.typ", "Ada's again.\n").await.ok();
    session.commit("Later").await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);
}

/// Renaming or deleting a file is that person's change, and a renamed file
/// chosen by its old name still credits those who edited it.
#[tokio::test]
async fn renaming_and_deleting_earn_credit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let commit = format!("{}/commit", session.path);
    let credits_grace = |message: &str| {
        let credited = co_authors(message);
        credited.len() == 1 && credited[0].starts_with("Grace <")
    };

    graces.rename("a.typ", "renamed.typ").await.ok();
    let old_name = json!({ "message": "Rename", "paths": ["a.typ"] });
    ada.post(&commit, old_name).await.ok();
    assert_eq!(remote.read("renamed.typ").as_deref(), Some("A.\n"));
    assert!(credits_grace(&remote.log()[0].message));

    // A new file under the old name isn't the renamed one: Grace has no part in it.
    graces.rename("renamed.typ", "moved.typ").await.ok();
    session.write("renamed.typ", "Ada's new file.\n").await.ok();
    let only = json!({ "message": "New file", "paths": ["renamed.typ"] });
    ada.post(&commit, only).await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);
    assert_eq!(remote.read("moved.typ"), None);
    graces.rename("moved.typ", "a.typ").await.ok();

    // Renamed and then deleted, it is the old name that goes: still Grace's.
    graces.rename("renamed.typ", "draft.typ").await.ok();
    let draft = format!("{}/files/draft.typ", graces.path);
    grace.delete(&draft).await.ok();
    let gone = json!({ "message": "Gone", "paths": ["renamed.typ"] });
    ada.post(&commit, gone).await.ok();
    assert_eq!(remote.read("renamed.typ"), None);
    assert!(credits_grace(&remote.log()[0].message));

    let delete = format!("{}/files/b.typ", graces.path);
    grace.delete(&delete).await.ok();
    session.commit("Delete").await.ok();
    assert_eq!(remote.read("b.typ"), None);
    assert!(credits_grace(&remote.log()[0].message));
}

/// Restoring a file to the version it already has is not an edit.
#[tokio::test]
async fn a_restore_that_changes_nothing_earns_no_credit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    session.write("b.typ", "Ada's.\n").await.ok();
    let restore = json!({ "path": "a.typ", "commit": remote.head().to_string() });
    let restored = grace
        .post(&format!("{}/restore", graces.path), restore)
        .await;
    assert_eq!(restored.json()["saved"], json!(null));
    assert_eq!(session.view().await["changes"].as_array().unwrap().len(), 1);

    session.commit("Ada's").await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);
}

/// Whoever writes the merged text of a conflict is credited for it, and git
/// reads the co-authors of a commit that settles a conflict.
#[tokio::test]
async fn settling_a_conflict_credits_whoever_wrote_the_result() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    session.write("a.typ", "Ada's.\n").await.ok();
    remote.push("Outside", &[("a.typ", "Main's.\n")]);
    let mut found = json!(null);
    let reached = support::eventually(async || {
        found = session.view().await["conflicts"][0].clone();
        !found.is_null()
    })
    .await;
    assert!(reached, "the conflict never showed up");

    let merged = json!({
        "path": "a.typ",
        "text": "Ada's and main's, by Grace.\n",
        "theirs_version": found["theirs_version"],
        "mine_version": found["mine_version"],
    });
    grace
        .post(&format!("{}/resolve", graces.path), merged)
        .await
        .ok();
    session.commit("Settled").await.ok();

    let head = &remote.log()[0];
    assert_eq!(head.parents, 2);
    let credited = co_authors(&head.message);
    assert_eq!(credited.len(), 1, "{:?}", head.message);
    assert!(credited[0].starts_with("Grace <"), "{credited:?}");
    // The session's side stays Ada's: Grace only put the two together.
    let history = ada.get("/api/w/docs/history?path=a.typ").await.json();
    assert_eq!(history[0]["resolved"]["ours_by"], json!(["Ada"]));
    let read = trailers(&head.message);
    assert!(
        read.contains(&"Settled-conflict: a.typ".to_owned()),
        "{read:?}"
    );
}
