//! Reverting what a commit did to a file that was edited since. What clashes
//! with those edits gets into the file as a conflict.

mod support;

use git2::Oid;
use reqwest::StatusCode;
use serde_json::json;
use support::{App, Remote, Session};

/// A text with a line for each of these, far enough apart to merge by themselves.
fn text(a: &str, b: &str, c: &str) -> String {
    format!("{a}\n\nBetween.\n\n{b}\n\nBetween.\n\n{c}\n")
}

/// Pushes a commit that changes the first two lines of `main.typ`.
fn edit(remote: &Remote) -> Oid {
    let edited = text("One, edited.", "Two, edited.", "Three.");
    remote.push("Edit both", &[("main.typ", &edited)])
}

async fn revert(session: &Session<'_>, path: &str, commit: Oid) -> support::Answer {
    let body = json!({ "path": path, "commit": commit.to_string(), "undo": true });
    session.post("restore", body).await
}

fn clash(mine: &str, theirs: &str) -> String {
    format!("<<<<<<< This session\n{mine}\n=======\n{theirs}\n>>>>>>> Before “Edit both”")
}

#[tokio::test]
async fn a_clean_revert_leaves_no_conflict() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let commit = edit(&remote);
    let session = ada.start_session("docs").await;
    let later = text("One, edited.", "Two, edited.", "Three, later.");
    session.write("main.typ", later).await.ok();

    let done = revert(&session, "main.typ", commit).await.json();
    assert_eq!(done["conflict_line"], json!(null));
    let reverted = text("One.", "Two.", "Three, later.");
    session.saved("main.typ", &reverted).await;
    assert_eq!(session.view().await["unsettled"], json!([]));
    session.commit("Revert").await.ok();
}

/// Until its markers are gone the file can't be committed, and others can.
#[tokio::test]
async fn a_partly_clashing_revert_takes_back_the_rest() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let files = [("main.typ", &*old), ("other.typ", "Other.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let commit = edit(&remote);
    let session = ada.start_session("docs").await;
    let later = text("One, later.", "Two, edited.", "Three, later.");
    session.write("main.typ", &*later).await.ok();
    let mut live = session.live().await;
    live.open("main.typ").await;

    let done = revert(&session, "main.typ", commit).await.json();
    assert_eq!(done["conflict_line"], 1);
    let conflict = clash("One, later.", "One.");
    let partly = text(&conflict, "Two.", "Three, later.");
    live.shows("main.typ", &partly).await;
    assert_eq!(
        session.view().await["unsettled"],
        json!([{ "path": "main.typ", "line": 1 }])
    );
    // What was there is in the history.
    let saved = ada.saved_file("docs", done["saved"].as_str().unwrap(), "main.typ");
    assert_eq!(saved.await, later);

    revert(&session, "main.typ", commit)
        .await
        .refused(StatusCode::CONFLICT);
    let refused = session.commit("Too early").await;
    let refused = refused.refused(StatusCode::CONFLICT);
    assert_eq!(refused["conflicts"], json!(["main.typ"]));
    session.write("other.typ", "Other, too.\n").await.ok();
    session.commit_only("Other", &["other.typ"]).await.ok();
    assert_eq!(remote.read("other.typ").unwrap(), "Other, too.\n");

    let settled = text("One, settled.", "Two.", "Three, later.");
    session.write("main.typ", &*settled).await.ok();
    assert_eq!(session.view().await["unsettled"], json!([]));
    session.commit("Settle").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), settled);
}

#[tokio::test]
async fn a_fully_clashing_revert_only_adds_conflicts() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, later.", "Three.");
    remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    revert(&session, "main.typ", commit).await.ok();
    let (one, two) = (clash("One, later.", "One."), clash("Two, later.", "Two."));
    session.saved("main.typ", &text(&one, &two, "Three.")).await;
    // The document can still be made, with what the session has.
    let pdf = session
        .get("pdf?main=main.typ")
        .await
        .expect(StatusCode::OK);
    assert!(pdf.body.starts_with(b"%PDF"));

    session.write("main.typ", &*later).await.ok();
    assert_eq!(session.changes().await, [""; 0]);
}

/// These have no lines to put a conflict in.
#[tokio::test]
async fn an_edited_file_that_the_commit_added_is_not_reverted() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "Main.\n")]).await;
    let added = remote.push("Add", &[("new.typ", "New.\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("new.typ", "New.\nMore.\n").await.ok();
    revert(&session, "new.typ", added)
        .await
        .refused(StatusCode::CONFLICT);
    session.saved("new.typ", "New.\nMore.\n").await;
}
