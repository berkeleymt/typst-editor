//! Putting main's side of conflicts into the files, to settle them there.

mod support;

use axum::http::StatusCode;
use serde_json::json;
use support::{Answer, App, Session};

fn text(one: &str, two: &str, three: &str) -> String {
    format!("Rules\n\n{one}\n\nBreak.\n\n{two}\n\nBreak.\n\n{three}\n")
}

fn clash(mine: &str, theirs: &str) -> String {
    format!("<<<<<<< This session\n{mine}\n=======\n{theirs}\n>>>>>>> main")
}

async fn rebase(session: &Session<'_>) -> Answer {
    session.post("rebase", json!({})).await
}

async fn settle(session: &Session<'_>, path: &str, keep: &str) -> Answer {
    let body = json!({ "path": path, "keep": keep });
    session.post("settle", body).await
}

async fn listed(session: &Session<'_>, what: &str) -> Vec<String> {
    let view = session.view().await;
    let files = view[what].as_array().unwrap().iter();
    files
        .map(|file| file["path"].as_str().unwrap().to_owned())
        .collect()
}

const NONE: [&str; 0] = [];

#[tokio::test]
async fn a_conflict_is_in_the_text_once_rebased() {
    let mut app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let files = [("main.typ", &*old), ("other.typ", "Other.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let id = ada.start_session("docs").await.id.clone();
    let session = ada.session("docs", &id);
    session
        .write("main.typ", text("One, mine.", "Two.", "Three."))
        .await
        .ok();
    session.write("other.typ", "Other, mine.\n").await.ok();
    remote.push(
        "Theirs",
        &[("main.typ", &text("One, theirs.", "Two.", "Three, theirs."))],
    );
    session.conflict("main.typ").await;

    // Only what doesn't clash comes in by itself.
    let before = text("One, mine.", "Two.", "Three, theirs.");
    session.saved("main.typ", &before).await;
    let done = rebase(&session).await.json();
    let saved = ada.saved_file("docs", done["saved"].as_str().unwrap(), "main.typ");
    assert_eq!(saved.await, before);
    let conflict = clash("One, mine.", "One, theirs.");
    let marked = text(&conflict, "Two.", "Three, theirs.");
    session.saved("main.typ", &marked).await;
    assert_eq!(listed(&session, "conflicts").await, NONE);
    app.restart().await;
    let session = ada.session("docs", &id);
    assert_eq!(listed(&session, "unsettled").await, ["main.typ"]);
    let refused = session.commit_only("All", &["main.typ"]).await;
    refused.refused(StatusCode::CONFLICT);
    session.commit_only("The other", &["other.typ"]).await.ok();
    assert_eq!(listed(&session, "unsettled").await, ["main.typ"]);

    let settled = text("One, both.", "Two.", "Three, theirs.");
    session.write("main.typ", &*settled).await.ok();
    assert_eq!(listed(&session, "unsettled").await, NONE);
    session.commit("Settle").await.ok();
    assert_eq!(remote.read("main.typ").as_deref(), Some(&*settled));
}

#[tokio::test]
async fn main_changing_the_lines_again_updates_its_side() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session
        .write("main.typ", text("One, mine.", "Two, mine.", "Three."))
        .await
        .ok();
    let push = |one: &str, two: &str| {
        remote.push("Theirs", &[("main.typ", &text(one, two, "Three."))]);
    };
    push("One, theirs.", "Two, theirs.");
    session.conflict("main.typ").await;
    rebase(&session).await.ok();

    // Typed in one conflict, with the other settled. A divider is not a broken marker.
    let now = text(
        &clash("One, mine, longer.\n===", "One, theirs."),
        "Two, mine.",
        "Three.",
    );
    session.write("main.typ", &*now).await.ok();
    push("One, theirs again.", "Two, theirs.");
    session.conflict("main.typ").await;
    session.saved("main.typ", &now).await;
    rebase(&session).await.ok();
    let now = now.replace("One, theirs.", "One, theirs again.");
    session.saved("main.typ", &now).await;
    assert_eq!(listed(&session, "conflicts").await, NONE);
    assert_eq!(listed(&session, "unsettled").await, ["main.typ"]);

    // With a broken marker nobody can tell the sides apart, so the text stays.
    let broken = now.replace("=======\n", "");
    session.write("main.typ", &*broken).await.ok();
    push("One, thrice.", "Two, theirs.");
    session.conflict("main.typ").await;
    let refused = rebase(&session).await.refused(StatusCode::CONFLICT);
    assert_eq!(refused["paths"], json!(["main.typ"]));
    session.saved("main.typ", &broken).await;
    assert_eq!(listed(&session, "conflicts").await, ["main.typ"]);
    settle(&session, "main.typ", "current").await.ok();
    session.saved("main.typ", &broken).await;
    rebase(&session).await.ok();
    assert_eq!(listed(&session, "conflicts").await, NONE);
    // What was marked as resolved is ordinary text, so that can clash too.
    let text = session.read("main.typ").await.text();
    assert!(text.contains("One, mine, longer."), "{text}");
    assert!(text.contains("One, thrice."), "{text}");
    assert_eq!(listed(&session, "unsettled").await, ["main.typ"]);
}

/// Markers can't show these, so a version is chosen.
#[tokio::test]
async fn images_and_deleted_files_are_chosen_between() {
    let app = App::start().await;
    let files = [("gone.typ", "Gone.\n"), ("kept.typ", "Kept.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let image = |byte: u8| vec![0x89, b'P', b'N', b'G', 0, 0xff, byte];
    session.write("logo.png", image(1)).await.ok();
    session.write("gone.typ", "Gone, mine.\n").await.ok();
    session.remove("kept.typ").await.ok();
    remote.push_bytes("Logo", &[("logo.png", &image(2))]);
    remote.push("Kept", &[("kept.typ", "Kept, theirs.\n")]);
    remote.delete("Gone", "gone.typ");
    for path in ["logo.png", "kept.typ", "gone.typ"] {
        session.conflict(path).await;
    }
    rebase(&session).await.ok();
    assert_eq!(listed(&session, "conflicts").await, NONE);
    let all = ["gone.typ", "kept.typ", "logo.png"];
    assert_eq!(listed(&session, "unsettled").await, all);
    session.saved("gone.typ", "Gone, mine.\n").await;

    settle(&session, "logo.png", "current").await.ok();
    settle(&session, "gone.typ", "theirs").await.ok();
    settle(&session, "kept.typ", "theirs").await.ok();
    assert_eq!(listed(&session, "unsettled").await, NONE);
    session.saved("kept.typ", "Kept, theirs.\n").await;
    session.read("gone.typ").await.expect(StatusCode::NOT_FOUND);
    assert_eq!(session.changes().await, ["logo.png"]);
}

#[tokio::test]
async fn a_file_renamed_twice_gets_one_of_the_names() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("draft.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("draft.typ", "mine.typ").await.ok();
    remote.rename("draft.typ", "theirs.typ", &old);
    session.conflict("mine.typ").await;
    rebase(&session).await.ok();
    let view = session.view().await;
    assert_eq!(view["unsettled"][0]["kind"], "name");
    assert_eq!(view["unsettled"][0]["theirs_path"], "theirs.typ");
    settle(&session, "mine.typ", "theirs").await.ok();
    assert_eq!(session.files().await, ["theirs.typ"]);
    assert_eq!(listed(&session, "unsettled").await, NONE);
}

#[tokio::test]
async fn a_reverts_conflict_is_settled_before_one_with_main() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let edited = text("One, edited.", "Two.", "Three.");
    let commit = remote.push("Edit", &[("main.typ", &edited)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session
        .write("main.typ", text("One, mine.", "Two.", "Three."))
        .await
        .ok();
    let revert = json!({ "path": "main.typ", "commit": commit.to_string(), "undo": true });
    session.post("restore", revert).await.ok();
    remote.push(
        "Again",
        &[("main.typ", &text("One, again.", "Two.", "Three."))],
    );
    session.conflict("main.typ").await;
    rebase(&session).await.refused(StatusCode::CONFLICT);
    session
        .write("main.typ", text("One, mine.", "Two.", "Three."))
        .await
        .ok();
    rebase(&session).await.ok();
    let marked = text(&clash("One, mine.", "One, again."), "Two.", "Three.");
    session.saved("main.typ", &marked).await;
}

#[tokio::test]
async fn a_name_is_only_taken_if_it_is_free_and_keeps_later_edits() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("draft.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("draft.typ", "mine.typ").await.ok();
    remote.rename("draft.typ", "theirs.typ", &old);
    session.conflict("mine.typ").await;
    rebase(&session).await.ok();
    let edited = text("One, edited.", "Two.", "Three.");
    session.write("mine.typ", &*edited).await.ok();
    session.write("theirs.typ", "New.\n").await.ok();
    let refused = settle(&session, "mine.typ", "theirs").await;
    refused.refused(StatusCode::CONFLICT);
    session.saved("theirs.typ", "New.\n").await;
    session.remove("theirs.typ").await.ok();
    settle(&session, "mine.typ", "theirs").await.ok();
    assert_eq!(session.files().await, ["theirs.typ"]);
    session.saved("theirs.typ", &edited).await;
}

#[tokio::test]
async fn names_no_longer_clash_once_main_has_ours() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("draft.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("draft.typ", "mine.typ").await.ok();
    remote.rename("draft.typ", "theirs.typ", &old);
    session.conflict("mine.typ").await;
    rebase(&session).await.ok();
    let main = remote.rename("theirs.typ", "mine.typ", &old).to_string();
    let followed = async || session.view().await["main_commit"] == main;
    assert!(support::eventually(followed).await);
    assert_eq!(listed(&session, "conflicts").await, NONE);
    assert_eq!(listed(&session, "unsettled").await, NONE);
    assert_eq!(session.files().await, ["mine.typ"]);
}

#[tokio::test]
async fn what_was_typed_on_mains_side_stays_when_main_deletes_the_file() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mine = text("One, mine.", "Two.", "Three.");
    session.write("main.typ", &*mine).await.ok();
    let theirs = text("One, theirs.", "Two.", "Three.");
    remote.push("Theirs", &[("main.typ", &theirs)]);
    session.conflict("main.typ").await;
    rebase(&session).await.ok();
    let typed = clash("One, mine.", "One, theirs, typed.");
    let typed = text(&typed, "Two.", "Three.");
    session.write("main.typ", &*typed).await.ok();
    remote.delete("Gone", "main.typ");
    session.conflict("main.typ").await;
    rebase(&session).await.ok();
    let both = text("One, mine.\nOne, theirs, typed.", "Two.", "Three.");
    session.saved("main.typ", &both).await;
    assert_eq!(session.view().await["unsettled"][0]["kind"], "choice");
}

#[tokio::test]
async fn spaces_typed_on_mains_side_stay() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("a.md", &old)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mine = text("One, mine.", "Two.", "Three.");
    session.write("a.md", &*mine).await.ok();
    let push = |one: &str| remote.push("Theirs", &[("a.md", &text(one, "Two.", "Three."))]);
    push("One, theirs.");
    session.conflict("a.md").await;
    rebase(&session).await.ok();
    let typed = text(&clash("One, mine.", "One, theirs.  "), "Two.", "Three.");
    session.write("a.md", &*typed).await.ok();
    push("One, again.");
    session.conflict("a.md").await;
    rebase(&session).await.ok();
    let now = clash("One, mine.\nOne, theirs.  ", "One, again.");
    session.saved("a.md", &text(&now, "Two.", "Three.")).await;
}

/// There is no editor for one to take markers out in.
#[tokio::test]
async fn a_clash_in_an_svg_is_settled_by_choosing() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("a.svg", "<svg id='1'/>\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("a.svg", "<svg id='2'/>\n").await.ok();
    remote.push("Three", &[("a.svg", "<svg id='3'/>\n")]);
    session.conflict("a.svg").await;
    rebase(&session).await.ok();
    assert_eq!(session.view().await["unsettled"][0]["kind"], "choice");
    session.saved("a.svg", "<svg id='2'/>\n").await;
}
