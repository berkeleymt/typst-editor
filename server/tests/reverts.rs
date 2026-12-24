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
    assert_eq!(done["conflict"], json!(null));
    let reverted = text("One.", "Two.", "Three, later.");
    session.saved("main.typ", &reverted).await;
    assert_eq!(session.view().await["unsettled"], json!([]));
    session.commit("Revert").await.ok();
}

/// Until it is settled the file can't be committed, and others can.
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
    assert_eq!(done["conflict"]["line"], 1);
    let conflict = clash("One, later.", "One.");
    let partly = text(&conflict, "Two.", "Three, later.");
    live.shows("main.typ", &partly).await;
    assert_eq!(
        session.view().await["unsettled"],
        json!([{ "path": "main.typ", "name": "Before “Edit both”", "is_main": false, "theirs_path": null, "kind": "markers", "line": 1, "is_broken": false }])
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

async fn settle(session: &Session<'_>, path: &str, keep: &str) -> support::Answer {
    let body = json!({ "path": path, "keep": keep });
    session.post("settle", body).await
}

async fn unsettled(session: &Session<'_>) -> Vec<String> {
    let view = session.view().await;
    let files = view["unsettled"].as_array().unwrap().iter();
    files
        .map(|file| file["path"].as_str().unwrap().to_owned())
        .collect()
}

/// It takes more than breaking the markers, a restart or a rename to end one.
#[tokio::test]
async fn a_broken_marker_is_still_a_conflict() {
    let mut app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, edited.", "Three.");
    remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let id = ada.start_session("docs").await.id.clone();
    let session = ada.session("docs", &id);
    revert(&session, "main.typ", commit).await.ok();

    let broken = text("<<<< This\nOne, later.\nOne.", "Two.", "Three.");
    session.write("main.typ", &*broken).await.ok();
    assert_eq!(unsettled(&session).await, ["main.typ"]);
    session.rename("main.typ", "guide.typ").await.ok();
    assert_eq!(unsettled(&session).await, ["guide.typ"]);
    let pushed = text("One, later.", "Two, edited.", "Three, pushed.");
    remote.push("Three", &[("main.typ", &pushed)]);
    let broken = broken.replace("Three.", "Three, pushed.");
    session.saved("guide.typ", &broken).await;
    app.restart().await;
    let session = ada.session("docs", &id);
    assert_eq!(unsettled(&session).await, ["guide.typ"]);
    session
        .commit("Too early")
        .await
        .refused(StatusCode::CONFLICT);

    settle(&session, "guide.typ", "current").await.ok();
    assert_eq!(unsettled(&session).await, [""; 0]);
    session.saved("guide.typ", &broken).await;
    session.commit("As it is").await.ok();
}

#[tokio::test]
async fn discarding_or_restoring_the_file_ends_its_conflict() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, later.", "Three.");
    let main = remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let restore = json!({ "path": "main.typ", "commit": main.to_string() });
    for (how, body) in [
        ("discard", json!({ "path": "main.typ" })),
        ("restore", restore),
    ] {
        revert(&session, "main.typ", commit).await.ok();
        assert_eq!(unsettled(&session).await, ["main.typ"]);
        session.post(how, body).await.ok();
        assert_eq!(unsettled(&session).await, [""; 0]);
        session.saved("main.typ", &later).await;
    }
}

/// An undo in the editor brings back the text as it was.
#[tokio::test]
async fn markers_that_come_back_are_a_conflict_again() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, edited.", "Three.");
    remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    revert(&session, "main.typ", commit).await.ok();
    let marked = text(&clash("One, later.", "One."), "Two.", "Three.");
    session.saved("main.typ", &marked).await;

    let quoted = text("One, later.", "Two.", ">> Three.");
    session.write("main.typ", &*quoted).await.ok();
    assert_eq!(unsettled(&session).await, [""; 0]);
    session.write("main.typ", &*marked).await.ok();
    assert_eq!(unsettled(&session).await, ["main.typ"]);
    session
        .commit("Too early")
        .await
        .refused(StatusCode::CONFLICT);

    settle(&session, "main.typ", "current").await.ok();
    session.write("main.typ", &*quoted).await.ok();
    session.write("main.typ", &*marked).await.ok();
    assert_eq!(unsettled(&session).await, [""; 0]);
    session.commit("As it is").await.ok();
}

#[tokio::test]
async fn markers_that_come_back_after_another_revert_are_a_conflict_again() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let first = edit(&remote);
    let later = text("One, later.", "Two, edited.", "Three.");
    remote.push("Later", &[("main.typ", &later)]);
    let third = text("One, later.", "Two, edited.", "Three, too.");
    let second = remote.push("Third", &[("main.typ", &third)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    revert(&session, "main.typ", first).await.ok();
    let marked = |three: &str| text(&clash("One, later.", "One."), "Two.", three);
    session.saved("main.typ", &marked("Three, too.")).await;

    let settled = text("One, later.", "Two.", "Three, too.");
    session.write("main.typ", &*settled).await.ok();
    revert(&session, "main.typ", second).await.ok();
    let reverted = text("One, later.", "Two.", "Three.");
    session.saved("main.typ", &reverted).await;
    assert_eq!(unsettled(&session).await, [""; 0]);
    session.write("main.typ", &*marked("Three.")).await.ok();
    assert_eq!(unsettled(&session).await, ["main.typ"]);
}

/// Markers can't show these, so the file stays as it is until a version is chosen.
#[tokio::test]
async fn reverting_an_added_or_deleted_file() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let added = remote.push("Add", &[("new.typ", "New.\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("new.typ", "New.\nMore.\n").await.ok();
    let done = revert(&session, "new.typ", added).await.json();
    assert_eq!(done["conflict"]["kind"], "choice");
    assert_eq!(done["conflict"]["theirs_deleted"], true);
    session.saved("new.typ", "New.\nMore.\n").await;
    session
        .commit("Too early")
        .await
        .refused(StatusCode::CONFLICT);
    settle(&session, "new.typ", "current").await.ok();
    session.saved("new.typ", "New.\nMore.\n").await;
    revert(&session, "new.typ", added).await.ok();
    let done = settle(&session, "new.typ", "theirs").await.json();
    session.read("new.typ").await.expect(StatusCode::NOT_FOUND);
    let saved = ada.saved_file("docs", done["saved"].as_str().unwrap(), "new.typ");
    assert_eq!(saved.await, "New.\nMore.\n");

    session.remove("main.typ").await.ok();
    let done = revert(&session, "main.typ", commit).await.json();
    assert_eq!(done["conflict"]["mine"], "deleted");
    assert_eq!(unsettled(&session).await, ["main.typ"]);
    settle(&session, "main.typ", "theirs").await.ok();
    session.saved("main.typ", &old).await;
    assert_eq!(unsettled(&session).await, [""; 0]);
}

/// Its file is as in that version already, but which one it is was still to be chosen.
#[tokio::test]
async fn restoring_what_the_file_already_is_ends_its_conflict() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "Main.\n")]).await;
    let added = remote.push("Add", &[("new.typ", "New.\n")]);
    let main = remote.push("More", &[("new.typ", "New.\nMore.\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let commit = main.to_string();
    for (how, body) in [
        ("restore", json!({ "path": "new.typ", "commit": commit })),
        ("restore-all", json!({ "commit": commit })),
    ] {
        revert(&session, "new.typ", added).await.ok();
        assert_eq!(unsettled(&session).await, ["new.typ"]);
        session.post(how, body).await.ok();
        assert_eq!(unsettled(&session).await, [""; 0]);
    }
}

/// There is no editor for one to take markers out in.
#[tokio::test]
async fn a_clash_in_an_svg_is_settled_by_choosing() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("a.svg", "<svg id='1'/>\n")]).await;
    let commit = remote.push("Two", &[("a.svg", "<svg id='2'/>\n")]);
    remote.push("Three", &[("a.svg", "<svg id='3'/>\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let done = revert(&session, "a.svg", commit).await.json();
    assert_eq!(done["conflict"]["kind"], "choice");
    session.saved("a.svg", "<svg id='3'/>\n").await;
    settle(&session, "a.svg", "theirs").await.ok();
    session.saved("a.svg", "<svg id='1'/>\n").await;
}
