//! A file changed both in a session and on the default branch.

mod support;

use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{App, Session};

const FILES: &[(&str, &str)] = &[
    ("main.typ", "= Title\n\nOne.\n\nTwo.\n"),
    ("other.typ", "Other.\n"),
    ("logo.png", "not really a picture"),
];

/// Waits for the conflict on `path` to show a newer version of main's side than `before` did.
async fn conflict_after(session: &Session<'_>, path: &str, before: &Value) -> Value {
    let mut found = Value::Null;
    let reached = support::eventually(async || {
        found = session.conflict(path).await;
        found["theirs_version"] != before["theirs_version"]
    })
    .await;
    assert!(reached, "the conflict on {path} never showed the new push");
    found
}

/// The whole text of one side of a conflict between two texts.
fn text_of(conflict: &Value, side: &str) -> String {
    let parts = conflict["parts"].as_array().unwrap().iter();
    let texts = parts.map(|part| match part["kind"].as_str().unwrap() {
        "agreed" => part["text"].as_str().unwrap(),
        _ => part[side].as_str().unwrap(),
    });
    texts.collect()
}

/// Settles `path` with merged text, made from the session's text as it is now.
async fn merged(
    session: &Session<'_>,
    path: &str,
    text: &str,
    theirs_version: &Value,
) -> support::Answer {
    let mine_version = session.conflict(path).await["mine_version"].clone();
    let body = json!({
        "path": path,
        "keep": "merged",
        "text": text,
        "theirs_version": theirs_version,
        "mine_version": mine_version,
    });
    session.post("resolve", body).await
}

#[tokio::test]
async fn a_conflict_comes_with_both_sides_and_is_settled_with_merged_text() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session
        .write("main.typ", "= Title\n\nOne, says Ada.\n\nTwo.\n")
        .await
        .ok();
    remote.push(
        "Reword",
        &[("main.typ", "= Title\n\nOne, says main.\n\nTwo.\n")],
    );

    let c = session.conflict("main.typ").await;
    assert_eq!(c["kind"], "texts");
    assert_eq!(text_of(&c, "mine"), "= Title\n\nOne, says Ada.\n\nTwo.\n");
    assert_eq!(
        text_of(&c, "theirs"),
        "= Title\n\nOne, says main.\n\nTwo.\n"
    );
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
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session
        .write("main.typ", "= Ada's title\n\nOne.\n\nTwo.\n")
        .await
        .ok();
    remote.push(
        "Retitle",
        &[("main.typ", "= Main's title\n\nOne.\n\nTwo.\n")],
    );
    let first = session.conflict("main.typ").await;

    // While Ada is merging, main moves again.
    remote.push(
        "Retitle again",
        &[("main.typ", "= Main's second title\n\nOne.\n\nTwo.\n")],
    );
    let mut second = Value::Null;
    assert!(
        support::eventually(async || {
            second = session.conflict("main.typ").await;
            text_of(&second, "theirs") == "= Main's second title\n\nOne.\n\nTwo.\n"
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
        session.conflict("main.typ").await["theirs_version"],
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
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    // Ada deletes a file main edits, and replaces an image main replaces too.
    session.remove("other.typ").await.ok();
    session
        .write("logo.png", vec![0xff, 0xd8, 0x00, 0x01])
        .await
        .ok();
    remote.push("Edit both", &[("other.typ", "Other, edited.\n")]);
    remote.push_bytes("New logo", &[("logo.png", &[0xff, 0xd8, 0x00, 0x02])]);

    let deleted = session.conflict("other.typ").await;
    assert_eq!(deleted["kind"], "sides");
    assert_eq!(deleted["mine"], json!({ "kind": "deleted" }));
    assert_eq!(
        deleted["theirs"],
        json!({ "kind": "text", "text": "Other, edited.\n" })
    );
    let image = session.conflict("logo.png").await;
    assert_eq!(image["mine"], json!({ "kind": "binary" }));
    assert_eq!(image["theirs"], json!({ "kind": "binary" }));

    for c in [&deleted, &image] {
        let path = c["path"].as_str().unwrap();
        merged(&session, path, "text", &c["theirs_version"])
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    // No choice, merged text without the text, or a choice made on nothing.
    let versions = json!({
        "path": "other.typ",
        "mine_version": deleted["mine_version"],
        "theirs_version": deleted["theirs_version"],
    });
    let mut textless = versions.clone();
    textless["keep"] = json!("merged");
    let blind = json!({ "path": "other.typ", "keep": "mine" });
    for body in [versions, textless, blind] {
        session
            .post("resolve", body)
            .await
            .expect(StatusCode::UNPROCESSABLE_ENTITY);
    }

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

#[tokio::test]
async fn a_file_main_made_a_link_is_settled_by_keeping_one_side() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("other.typ", "Ada's.\n").await.ok();
    remote.link("Link", "other.typ", "main.typ");

    let conflict = session.conflict("other.typ").await;
    assert_eq!(conflict["kind"], "sides");
    merged(
        &session,
        "other.typ",
        "main.typ",
        &conflict["theirs_version"],
    )
    .await
    .expect(StatusCode::BAD_REQUEST);
    session.resolve("other.typ", "theirs").await.ok();
    session.write("main.typ", "Edited.\n").await.ok();
    session.commit("Keep the link").await.ok();
    assert!(remote.is_link_at(remote.head(), "other.typ"));
    // The session's side is recorded as the file it was.
    let ours = remote.parents(remote.head())[1];
    assert_eq!(remote.read_at(ours, "other.typ").unwrap(), "Ada's.\n");
    assert!(!remote.is_link_at(ours, "other.typ"));
}

#[tokio::test]
async fn merged_text_is_executable_when_main_made_it_so() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("other.typ", "Ada's.\n").await.ok();
    remote.push("Edit", &[("other.typ", "Main's.\n")]);
    remote.make_executable("Make it run", "other.typ");
    remote.push("Last", &[("last.typ", "Last.\n")]);
    assert!(
        support::eventually(async || session.view().await["files"]
            .to_string()
            .contains("last.typ"))
        .await
    );

    let conflict = session.conflict("other.typ").await;
    merged(
        &session,
        "other.typ",
        "Both.\n",
        &conflict["theirs_version"],
    )
    .await
    .ok();
    session.commit("Both").await.ok();
    assert_eq!(remote.read("other.typ").unwrap(), "Both.\n");
    assert!(remote.is_executable_at(remote.head(), "other.typ"));
    let ours = remote.parents(remote.head())[1];
    // That came in before the texts were settled.
    assert!(remote.is_executable_at(ours, "other.typ"));
}

#[tokio::test]
async fn a_moved_script_stays_executable_when_merged_with_a_new_file_on_main() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    remote.make_executable("Make it run", "other.typ");
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("other.typ", "deploy.typ").await.ok();
    remote.push("Its own", &[("deploy.typ", "Main's.\n")]);

    let conflict = session.conflict("deploy.typ").await;
    merged(
        &session,
        "deploy.typ",
        "Both.\n",
        &conflict["theirs_version"],
    )
    .await
    .ok();
    session.commit("Both").await.ok();
    assert!(remote.is_executable_at(remote.head(), "deploy.typ"));
}

#[tokio::test]
async fn a_choice_made_before_main_made_the_file_a_link_is_refused() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("other.typ").await.ok();
    remote.push("Edit", &[("other.typ", "main.typ")]);
    let conflict = session.conflict("other.typ").await;
    let seen = conflict["theirs_version"].clone();
    let link = remote.link("Link", "other.typ", "main.typ");
    let keep = json!({
        "path": "other.typ",
        "keep": "mine",
        "mine_version": conflict["mine_version"],
        "theirs_version": seen,
    });
    assert!(
        support::eventually(async || session.conflict("other.typ").await["theirs_version"] != seen)
            .await
    );

    session
        .post("resolve", keep)
        .await
        .expect(StatusCode::CONFLICT);
    assert!(remote.is_link_at(link, "other.typ"));
}

#[tokio::test]
async fn a_large_text_can_be_settled() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("other.typ", "Ada's.\n").await.ok();
    remote.push("Edit", &[("other.typ", "Main's.\n")]);

    let conflict = session.conflict("other.typ").await;
    let large = "1,2,3\n".repeat(600_000);
    merged(&session, "other.typ", &large, &conflict["theirs_version"])
        .await
        .ok();
    session.commit("Large").await.ok();
    assert!(remote.read("other.typ").unwrap() == large);
}

/// Ada reads a conflict and works out a merge; Grace keeps typing in the file
/// meanwhile. Ada's merge was made without Grace's new text, so it is refused
/// instead of overwriting it, and whatever settling does replace is kept.
#[tokio::test]
async fn settling_a_conflict_never_drops_what_was_typed_meanwhile() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let saved = async |id: &Value| ada.saved("docs", id).await;

    let mut g = grace.session("docs", &session.id).live().await;
    g.open("other.typ").await;
    g.append("other.typ", "Grace's first line.\n").await;
    session
        .saved("other.typ", "Other.\nGrace's first line.\n")
        .await;
    remote.push("Outside", &[("other.typ", "Main's other.\n")]);
    let seen = session.conflict("other.typ").await;

    // Grace types on while Ada is looking at the conflict.
    g.append("other.typ", "Grace's second line.\n").await;
    let now = "Other.\nGrace's first line.\nGrace's second line.\n";

    // Ada's merge, and her "take main's", were both decided on the old text: refused.
    let stale_merge = json!({
        "path": "other.typ",
        "keep": "merged",
        "text": "Main's other.\nGrace's first line.\n",
        "theirs_version": seen["theirs_version"],
        "mine_version": seen["mine_version"],
    });
    let refused = session
        .post("resolve", stale_merge)
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(refused["stale"], true);
    let stale_keep = json!({
        "path": "other.typ",
        "keep": "theirs",
        "mine_version": seen["mine_version"],
        "theirs_version": seen["theirs_version"],
    });
    session
        .post("resolve", stale_keep)
        .await
        .expect(StatusCode::CONFLICT);
    // Merged text must say which text it was merged from.
    let unversioned = json!({
        "path": "other.typ",
        "keep": "merged",
        "text": "x",
        "theirs_version": seen["theirs_version"],
    });
    session
        .post("resolve", unversioned)
        .await
        .expect(StatusCode::UNPROCESSABLE_ENTITY);
    g.shows("other.typ", now).await;
    session.saved("other.typ", now).await;

    // She reads it again and merges with everything in: accepted, and what
    // the merge replaced is kept.
    let seen = session.conflict("other.typ").await;
    assert_eq!(text_of(&seen, "mine"), now);
    let merge = "Main's other.\nGrace's first line.\nGrace's second line.\n";
    let body = json!({
        "path": "other.typ",
        "keep": "merged",
        "text": merge,
        "theirs_version": seen["theirs_version"],
        "mine_version": seen["mine_version"],
    });
    let done = session.post("resolve", body).await.json();
    assert_eq!(saved(&done["saved"]).await, now);
    g.shows("other.typ", merge).await;

    // Taking main's version keeps what it replaces, too.
    g.append("other.typ", "Grace's third line.\n").await;
    session
        .saved("other.typ", &format!("{merge}Grace's third line.\n"))
        .await;
    remote.push("Outside again", &[("other.typ", "Main's other, again.\n")]);
    session.conflict("other.typ").await;
    let done = session.resolve("other.typ", "theirs").await.json();
    assert_eq!(
        saved(&done["saved"]).await,
        format!("{merge}Grace's third line.\n")
    );
    g.shows("other.typ", "Main's other, again.\n").await;
    // Keeping the session's version replaces nothing.
    session.write("main.typ", "Ada's.\n").await.ok();
    remote.push("Outside, main.typ", &[("main.typ", "Main's.\n")]);
    session.conflict("main.typ").await;
    let done = session.resolve("main.typ", "mine").await.json();
    assert_eq!(done["saved"], Value::Null);
}

/// The session and the default branch make the same change, and then the
/// default branch takes it back. The session has nothing of its own in that
/// file, so its later commits must not bring the change back.
#[tokio::test]
async fn a_revert_on_main_is_not_undone_by_a_session_that_made_the_same_change() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    // The same change in both places, main's arriving second.
    session.write("other.typ", "Same.\n").await.ok();
    remote.push("Same change", &[("other.typ", "Same.\n")]);
    // The same change again, but the session only matches main after a conflict.
    session.write("logo.png", "session's picture").await.ok();
    remote.push("New picture", &[("logo.png", "main's picture")]);
    session.conflict("logo.png").await;
    session.write("logo.png", "main's picture").await.ok();

    // Nothing to commit, and neither file counts as changed afterwards.
    assert_eq!(
        session.post("commit", json!({})).await.json()["commit"],
        Value::Null
    );
    assert_eq!(session.changes().await, Vec::<String>::new());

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
    assert!(session.commit_only("Title", &["main.typ"]).await.json()["commit"].is_string());
    assert!(session.commit("Rest").await.json()["commit"].is_string());
    assert_eq!(remote.read("other.typ").unwrap(), "Other.\n");
    assert_eq!(remote.read("logo.png").unwrap(), "not really a picture");
    assert_eq!(remote.read("main.typ").unwrap(), "= New title\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
}

/// The same, when it is only some of what each side changed in the file.
#[tokio::test]
async fn a_revert_on_main_is_not_undone_when_only_part_of_the_changes_were_the_same() {
    let app = App::start().await;
    let text = |first: &str, middle: &str, last: &str| {
        format!("= Title\n\n{first}\n\nTwo.\n\n{middle}\n\nFour.\n\n{last}\n")
    };
    let start = text("Teh first.", "Three.", "Five.");
    let files = [("a.typ", start.as_str()), ("b.typ", start.as_str())];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    // Both fix the first line. Main also changes the last one, and in b.typ
    // the session has a change of its own in the middle.
    let fixed = text("The first.", "Three.", "Five.");
    let mine = text("The first.", "Three, says Ada.", "Five.");
    session.write("a.typ", fixed.as_str()).await.ok();
    session.write("b.typ", mine.as_str()).await.ok();
    let theirs = text("The first.", "Three.", "Five, says main.");
    remote.push("Fix", &[("a.typ", &theirs), ("b.typ", &theirs)]);

    // Nothing in a.typ is the session's own any more, so it follows main.
    session.saved("a.typ", &theirs).await;
    // The file is saved just before the session is compared with the new main.
    assert!(support::eventually(async || session.changes().await == ["b.typ"]).await);
    let merged = text("The first.", "Three, says Ada.", "Five, says main.");
    assert_eq!(session.read("b.typ").await.text(), merged);

    // Main takes the fix back, and Ada commits her own change.
    let reverted = text("Teh first.", "Three.", "Five, says main.");
    remote.push("Revert", &[("a.typ", &reverted), ("b.typ", &reverted)]);
    session.saved("a.typ", &reverted).await;
    session.commit("Ada's").await.ok();
    assert_eq!(remote.read("a.typ").unwrap(), reverted);
    assert_eq!(
        remote.read("b.typ").unwrap(),
        text("Teh first.", "Three, says Ada.", "Five, says main.")
    );
    assert_eq!(session.changes().await, Vec::<String>::new());
}

/// The same, with main's own change on the very next line, and then a conflict
/// in a file where part of the changes were the same: its history still says
/// what each side started from.
#[tokio::test]
async fn shared_changes_next_to_other_ones_are_recognized() {
    let app = App::start().await;
    let text = |a: &str, b: &str, c: &str| format!("{a}\n{b}\n\nThree.\n\nFour.\n\n{c}\n");
    let start = text("Teh first.", "Two.", "Five.");
    let files = [("a.typ", start.as_str()), ("b.typ", start.as_str())];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    let fixed = text("The first.", "Two.", "Five.");
    let mine = text("The first.", "Two.", "Five, says Ada.");
    session.write("a.typ", fixed.as_str()).await.ok();
    session.write("b.typ", mine.as_str()).await.ok();
    let theirs = text("The first.", "Two, says main.", "Five.");
    let clash = text("The first.", "Two.", "Five, says main.");
    remote.push_as("Outsider", "Fix", &[("a.typ", &theirs), ("b.typ", &clash)]);
    session.saved("a.typ", &theirs).await;

    session.conflict("b.typ").await;
    session.resolve("b.typ", "mine").await.ok();
    session.commit("Mine").await.ok();
    assert_eq!(remote.read("a.typ").unwrap(), theirs);
    assert_eq!(remote.read("b.typ").unwrap(), mine);
    let history = ada.log("docs", "commit", "path=b.typ").await;
    let resolved = &history[0]["resolved"];
    assert_eq!(resolved["theirs_by"], json!(["Outsider"]), "{history:?}");
}

/// Committing right after a push takes the push in before the background sync
/// does. Open editors are corrected then too, even with nothing to commit, or
/// what is typed next would put the old text back.
#[tokio::test]
async fn open_editors_get_an_outside_change_that_a_commit_took_in() {
    // No sync in the background, so the commit is always first.
    let app = App::start_with(&[("SYNC_INTERVAL_SECS", "3600")]).await;
    let start = "Teh first.\n\nTwo.\n\nThree.\n\nFour.\n";
    let fixed = "The first.\n\nTwo.\n\nThree.\n\nFour.\n";
    let theirs = "The first.\n\nTwo.\n\nThree.\n\nFour, says main.\n";
    let remote = app.workspace("docs", &[("a.typ", start)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("a.typ", fixed).await.ok();
    let mut editor = session.live().await;
    assert_eq!(editor.open("a.typ").await, fixed);

    remote.push("Fix", &[("a.typ", theirs)]);
    let done = session.commit("Fix").await.json();
    assert_eq!(done["commit"], Value::Null);
    editor.shows("a.typ", theirs).await;

    editor.append("a.typ", "Five.\n").await;
    session.saved("a.typ", &format!("{theirs}Five.\n")).await;
}

/// A commit that had a conflict settled on the way records both sides in git:
/// the session's side as its own commit, merged with main's. A wrong choice
/// can then be seen in the file's history and either original restored.
#[tokio::test]
async fn a_settled_conflict_is_recorded_in_history_with_both_sides() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let started = remote.head();

    // Without a conflict a commit is one commit, as before.
    session.write("logo.png", "a new picture").await.ok();
    session.commit("New picture").await.ok();
    assert_eq!(remote.log()[0].parents, 1);
    let history = ada.log("docs", "commit", "path=logo.png").await;
    assert_eq!(history[0]["resolved"], Value::Null);

    // Grace writes in main.typ, Ada in other.typ; someone outside changes both.
    let mut g = grace.session("docs", &session.id).live().await;
    g.open("main.typ").await;
    g.append("main.typ", "Grace's line.\n").await;
    let graces = "= Title\n\nOne.\n\nTwo.\nGrace's line.\n";
    session.saved("main.typ", graces).await;
    session.write("other.typ", "Ada's other.\n").await.ok();
    session.write("new.typ", "New.\n").await.ok();
    remote.push("Unrelated", &[("unrelated.typ", "Unrelated.\n")]);
    let fork = remote.head();
    remote.push_as(
        "Outsider",
        "Rewrite",
        &[
            ("main.typ", "= Rewritten\n"),
            ("other.typ", "Main's other.\n"),
        ],
    );
    let theirs = remote.head();

    // Ada takes main's version of main.typ, by mistake, and merges other.typ by hand.
    session.conflict("main.typ").await;
    session.resolve("main.typ", "theirs").await.ok();
    merged(
        &session,
        "other.typ",
        "Ada's and main's other.\n",
        &session.conflict("other.typ").await["theirs_version"],
    )
    .await
    .ok();
    // She touches up the merge afterwards; "our side" stays what it was before settling.
    session
        .write("other.typ", "Ada's and main's other, tidied.\n")
        .await
        .ok();
    let view = session.view().await;
    assert_eq!(support::names(&view["changes"]), ["new.typ", "other.typ"]);

    // main.typ is no longer a change, so there is nothing to choose there. The
    // next commit records its conflict, and not that of other.typ, which is one.
    session
        .commit_only("Nothing", &["main.typ"])
        .await
        .expect(StatusCode::BAD_REQUEST);
    session
        .commit_only("Take the rewrite", &["new.typ"])
        .await
        .ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Rewritten\n");
    assert_eq!(remote.read("other.typ").unwrap(), "Main's other.\n");
    let view = session.view().await;
    assert_eq!(support::names(&view["changes"]), ["other.typ"]);

    // On main it is a merge: main's side, and our side on top of what it was in conflict with.
    let merge = remote.parents(remote.head());
    assert_eq!(merge.len(), 2);
    assert_eq!(merge[0], theirs);
    assert_eq!(remote.parents(merge[1]), [theirs]);
    assert_eq!(remote.read_at(merge[1], "main.typ").unwrap(), graces);
    assert_eq!(
        remote.read_at(merge[1], "other.typ").unwrap(),
        "Main's other.\n"
    );
    assert_eq!(remote.read_at(merge[1], "new.typ"), None);
    assert_ne!(started, fork);

    // The file's history shows it, with both originals and the names on each side.
    let history = ada.log("docs", "commit", "path=main.typ").await;
    let entry = &history[0];
    assert_eq!(entry["summary"], "Take the rewrite");
    assert_eq!(entry["id"], remote.head().to_string());
    let resolved = &entry["resolved"];
    assert_eq!(resolved["ours"]["main.typ"]["commit"], merge[1].to_string());
    assert_eq!(resolved["theirs"]["main.typ"]["commit"], theirs.to_string());
    assert_eq!(resolved["paths"], json!(["main.typ"]));
    assert_eq!(resolved["ours_by"], json!(["Grace"]));
    assert_eq!(resolved["theirs_by"], json!(["Outsider"]));
    assert_eq!(history[1]["summary"], "Rewrite");
    assert_eq!(history[1]["resolved"], Value::Null);
    // So does the workspace's history, as one entry; our side's commit isn't listed as one.
    let log = ada.get("/api/w/docs/log").await.json();
    let listed = &log["entries"][0];
    assert_eq!(listed["id"], remote.head().to_string());
    assert_eq!(listed["parent"], theirs.to_string());
    assert_eq!(&listed["resolved"], resolved);
    let ours = merge[1].to_string();
    let entries = log["entries"].as_array().unwrap();
    // Only as the saved copy it also is, since taking main's version replaced it.
    let listed = entries.iter().filter(|e| e["id"] == ours.as_str());
    assert!(listed.map(|e| &e["kind"]).eq(["saved"]));
    let file = |commit: &Value| {
        format!(
            "/api/w/docs/history/{}/files/main.typ",
            commit.as_str().unwrap()
        )
    };
    assert_eq!(
        ada.get(&file(&resolved["ours"]["main.typ"]["commit"]))
            .await
            .text(),
        graces
    );
    assert_eq!(
        ada.get(&file(&resolved["theirs"]["main.typ"]["commit"]))
            .await
            .text(),
        "= Rewritten\n"
    );
    // It isn't part of another file's history.
    let other = ada.log("docs", "commit", "path=unrelated.typ").await;
    assert_eq!(other[0]["summary"], "Unrelated");

    // The wrong choice is undone by restoring our side from that commit.
    session
        .post(
            "restore",
            json!({ "path": "main.typ", "commit": resolved["ours"]["main.typ"]["commit"] }),
        )
        .await
        .ok();
    g.shows("main.typ", graces).await;

    // Committing the rest records other.typ's conflict, with our side as it
    // was before the merge and the touch-up.
    assert!(session.commit("The rest").await.json()["commit"].is_string());
    assert_eq!(
        remote.read("other.typ").unwrap(),
        "Ada's and main's other, tidied.\n"
    );
    assert_eq!(remote.read("main.typ").unwrap(), graces);
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
    let history = ada.log("docs", "commit", "path=other.typ").await;
    let resolved = &history[0]["resolved"];
    assert_eq!(resolved["paths"], json!(["other.typ"]));
    assert_eq!(resolved["ours_by"], json!(["Ada"]));
    let ours = format!(
        "/api/w/docs/history/{}/files/other.typ",
        resolved["ours"]["other.typ"]["commit"].as_str().unwrap()
    );
    assert_eq!(ada.get(&ours).await.text(), "Ada's other.\n");
    assert_eq!(session.view().await["changes"], json!([]));
    // The whole workspace's history lists each press of Commit once.
    let all = ada.log("docs", "commit", "").await;
    let summaries: Vec<&str> = all.iter().map(|e| e["summary"].as_str().unwrap()).collect();
    assert_eq!(
        summaries[..4],
        ["The rest", "Take the rewrite", "Rewrite", "Unrelated"]
    );

    // The next commit, with no conflict, is a single commit again.
    session.write("new.typ", "Newer.\n").await.ok();
    session.commit("Plain").await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
}

/// Main gets a file named like a folder the session added files in. The
/// session keeps receiving outside changes to other files, and taking main's
/// file drops the session's folder.
#[tokio::test]
async fn a_file_pushed_where_the_session_has_a_folder_can_be_settled() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("forms/waiver.typ", "Waiver.\n").await.ok();
    session.write("forms/consent.typ", "Consent.\n").await.ok();
    remote.push("A file called forms", &[("forms", "A file.\n")]);
    remote.push("Unrelated", &[("other.typ", "Main's other.\n")]);
    session.saved("other.typ", "Main's other.\n").await;
    assert_eq!(session.read("forms/waiver.typ").await.text(), "Waiver.\n");
    assert_eq!(session.read("forms/consent.typ").await.text(), "Consent.\n");

    let found = session.conflict("forms").await;
    assert_eq!(found["mine"], json!({ "kind": "folder" }));
    assert_eq!(
        found["theirs"],
        json!({ "kind": "text", "text": "A file.\n" })
    );
    session.commit("Mine").await.expect(StatusCode::CONFLICT);
    assert_eq!(remote.read("forms").as_deref(), Some("A file.\n"));

    session.resolve("forms", "theirs").await.ok();
    let view = session.view().await;
    assert_eq!(view["conflicts"], json!([]));
    assert_eq!(view["changes"], json!([]));
    assert_eq!(session.read("forms").await.text(), "A file.\n");
    session
        .read("forms/waiver.typ")
        .await
        .expect(StatusCode::NOT_FOUND);

    // The folder's files are saved, as anything a settlement replaces is.
    let saved = ada.log("docs", "saved", "folder=forms").await;
    assert_eq!(saved.len(), 1);
    assert_eq!(
        support::names(&saved[0]["files"]),
        ["forms/consent.typ", "forms/waiver.typ"]
    );
}

/// Keeping the session's folder instead replaces main's file with it.
#[tokio::test]
async fn a_folder_in_the_session_can_replace_a_file_pushed_in_its_place() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("forms/waiver.typ", "Waiver.\n").await.ok();
    session.write("forms/consent.typ", "Consent.\n").await.ok();
    remote.push("A file called forms", &[("forms", "A file.\n")]);
    session.conflict("forms").await;

    session.resolve("forms", "mine").await.ok();
    // Following main again doesn't bring the settled conflict back.
    remote.push("Unrelated", &[("other.typ", "Main's other.\n")]);
    session.saved("other.typ", "Main's other.\n").await;
    session.commit("Forms are a folder").await.ok();
    assert_eq!(
        remote.read("forms/consent.typ").as_deref(),
        Some("Consent.\n")
    );
    assert_eq!(
        remote.read("forms/waiver.typ").as_deref(),
        Some("Waiver.\n")
    );
}

/// Keeping the session's folder over a file pushed in its place keeps all of
/// the folder, not only the files edited here.
#[tokio::test]
async fn keeping_a_folder_keeps_the_files_nobody_edited() {
    let app = App::start().await;
    let files = [
        ("main.typ", "= Title\n"),
        ("forms/waiver.typ", "Waiver.\n"),
        ("forms/consent.typ", "Consent.\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("forms/waiver.typ", "Mine.\n").await.ok();
    remote.push("A file instead", &[("forms", "A file.\n")]);
    session.conflict("forms").await;
    let consent = session.read("forms/consent.typ").await;
    assert_eq!(consent.text(), "Consent.\n");

    session.resolve("forms", "mine").await.ok();
    session.commit("Keep the folder").await.ok();
    let committed = |path: &str| remote.read(path).unwrap();
    assert_eq!(committed("forms/waiver.typ"), "Mine.\n");
    assert_eq!(committed("forms/consent.typ"), "Consent.\n");
    // The commit's second parent is the session's side of the clash.
    let ours = remote.parents(remote.head())[1];
    let recorded = |path: &str| remote.read_at(ours, path).unwrap();
    assert_eq!(recorded("forms/waiver.typ"), "Mine.\n");
    assert_eq!(recorded("forms/consent.typ"), "Consent.\n");
}

/// Main replaces a folder with a file and then takes that back, leaving out a
/// file nobody edited here: the session's next commit doesn't bring it back.
#[tokio::test]
async fn a_file_main_drops_from_a_folder_stays_gone_after_a_clash() {
    let app = App::start().await;
    let files = [
        ("main.typ", "= Title\n"),
        ("forms/waiver.typ", "Waiver.\n"),
        ("forms/consent.typ", "Consent.\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("forms/waiver.typ", "Mine.\n").await.ok();
    remote.push("A file instead", &[("forms", "A file.\n")]);
    session.conflict("forms").await;
    remote.push("Another", &[("main.typ", "= Another\n")]);
    session.saved("main.typ", "= Another\n").await;
    remote.push("The folder again", &[("forms/waiver.typ", "Waiver.\n")]);

    let followed =
        support::eventually(async || session.changes().await == ["forms/waiver.typ"]).await;
    assert!(followed, "{}", session.view().await);
    session.commit("My waiver").await.ok();
    assert_eq!(remote.read("forms/waiver.typ").unwrap(), "Mine.\n");
    assert_eq!(remote.read("forms/consent.typ"), None);
}

/// Main deletes the file that the session's folder was settled against, then
/// puts it back: that is a new clash, not one already settled.
#[tokio::test]
async fn a_file_put_back_where_the_session_has_a_folder_conflicts_again() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("forms/waiver.typ", "Waiver.\n").await.ok();
    remote.push("A file called forms", &[("forms", "A file.\n")]);
    session.conflict("forms").await;
    session.resolve("forms", "mine").await.ok();

    remote.delete("No forms", "forms");
    remote.push("Unrelated", &[("other.typ", "Main's other.\n")]);
    session.saved("other.typ", "Main's other.\n").await;
    remote.push("Forms again", &[("forms", "A file.\n")]);
    session.conflict("forms").await;
    let refused = session.commit("Forms are a folder").await;
    refused.expect(StatusCode::CONFLICT);
    assert_eq!(remote.read("forms").as_deref(), Some("A file.\n"));
}

/// The other way round: the session adds a file where main adds a folder.
/// Keeping the file would delete main's folder, so that is refused; renaming
/// the file keeps both.
#[tokio::test]
async fn a_folder_pushed_where_the_session_has_a_file_is_not_deleted() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("notes", "Mine.\n").await.ok();
    remote.push("A folder called notes", &[("notes/x.typ", "Outside.\n")]);
    remote.push("Unrelated", &[("other.typ", "Main's other.\n")]);
    session.saved("other.typ", "Main's other.\n").await;

    let found = session.conflict("notes").await;
    assert_eq!(found["theirs"], json!({ "kind": "folder" }));
    assert_eq!(found["mine"], json!({ "kind": "text", "text": "Mine.\n" }));
    session.commit("Mine").await.expect(StatusCode::CONFLICT);
    session
        .resolve("notes", "mine")
        .await
        .expect(StatusCode::BAD_REQUEST);

    session.rename("notes", "notes.typ").await.ok();
    session.commit("Mine, renamed").await.ok();
    assert_eq!(remote.read("notes/x.typ").as_deref(), Some("Outside.\n"));
    assert_eq!(remote.read("notes.typ").as_deref(), Some("Mine.\n"));
    assert_eq!(session.read("notes/x.typ").await.text(), "Outside.\n");
}

/// Taking main's folder drops the session's file, which stays recoverable.
#[tokio::test]
async fn a_folder_pushed_in_place_of_the_sessions_file_can_be_taken() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("notes", "Mine.\n").await.ok();
    remote.push("A folder called notes", &[("notes/x.typ", "Outside.\n")]);
    session.conflict("notes").await;

    let settled = session.resolve("notes", "theirs").await.json();
    assert!(
        settled["saved"].is_string(),
        "the dropped file wasn't saved"
    );
    let view = session.view().await;
    assert_eq!(view["conflicts"], json!([]));
    assert_eq!(session.read("notes/x.typ").await.text(), "Outside.\n");

    // The commit that records the settlement goes through, with the
    // session's file as its second parent has it.
    session.write("notes/x.typ", "Edited.\n").await.ok();
    session.commit("After taking the folder").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(
        remote.read_at(parents[1], "notes").as_deref(),
        Some("Mine.\n")
    );
    assert_eq!(remote.read("notes/x.typ").as_deref(), Some("Edited.\n"));
}

/// An executable file the session edited, given up for main's folder, is
/// still executable on the session's side of the commit that records it.
#[tokio::test]
async fn a_file_given_up_for_a_folder_stays_executable_in_history() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("build", "#!/bin/sh\n")]).await;
    remote.make_executable("Executable", "build");
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("build", "#!/bin/sh\necho mine\n").await.ok();
    remote.delete("No script", "build");
    remote.push("A folder instead", &[("build/x.typ", "Outside.\n")]);
    let arrived = support::eventually(async || {
        let view = session.view().await;
        view["conflicts"][0]["theirs"]["kind"] == "folder"
    })
    .await;
    assert!(arrived, "main's folder never showed up as the other side");

    session.resolve("build", "theirs").await.ok();
    // Nothing of the session's is left there, so the next commit takes its side.
    session.write("other.typ", "Other.\n").await.ok();
    session.commit("Take the folder").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(
        remote.read_at(parents[1], "build").as_deref(),
        Some("#!/bin/sh\necho mine\n")
    );
    assert!(remote.is_executable_at(parents[1], "build"));
}

/// Ada turns a folder into a file. A push to something else doesn't undo it.
#[tokio::test]
async fn a_folder_made_into_a_file_survives_an_outside_push() {
    let app = App::start().await;
    let files = [("forms/waiver.typ", "Waiver.\n"), ("other.typ", "Other.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.rename("forms/waiver.typ", "waiver.typ").await.ok();
    session.write("forms", "Now a file.\n").await.ok();
    remote.push("Unrelated", &[("other.typ", "Main's other.\n")]);
    session.saved("other.typ", "Main's other.\n").await;
    assert_eq!(session.read("forms").await.text(), "Now a file.\n");

    session.commit("Forms are a file").await.ok();
    assert_eq!(remote.read("forms").as_deref(), Some("Now a file.\n"));
    assert_eq!(remote.read("waiver.typ").as_deref(), Some("Waiver.\n"));
}

/// Ada decides to keep the session's version looking at one push; another
/// push to the file lands before she clicks. Her choice would overwrite a
/// version she never saw, so it is refused until she has looked again.
#[tokio::test]
async fn keeping_one_side_is_refused_when_main_moved_since_it_was_shown() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let stale = async |body: Value| {
        let refused = session
            .post("resolve", body)
            .await
            .refused(StatusCode::CONFLICT);
        assert_eq!(refused["stale"], true);
    };

    session.write("other.typ", "Ada's other.\n").await.ok();
    remote.push("First push", &[("other.typ", "Main's other.\n")]);
    let seen = session.conflict("other.typ").await;
    remote.push("Second push", &[("other.typ", "Main's newer other.\n")]);
    let newer = conflict_after(&session, "other.typ", &seen).await;

    for side in ["mine", "theirs"] {
        let choice = json!({
            "path": "other.typ",
            "keep": side,
            "mine_version": seen["mine_version"],
            "theirs_version": seen["theirs_version"],
        });
        stale(choice).await;
    }
    assert_eq!(session.read("other.typ").await.text(), "Ada's other.\n");
    assert_eq!(session.conflict("other.typ").await, newer);

    // The file is then deleted outside: a choice made before that is refused
    // too, and one made knowing it goes through.
    remote.delete("Remove it", "other.typ");
    let deleted = conflict_after(&session, "other.typ", &newer).await;
    assert_eq!(deleted["theirs"], json!({ "kind": "deleted" }));
    let mut choice = json!({
        "path": "other.typ",
        "keep": "mine",
        "mine_version": newer["mine_version"],
        "theirs_version": newer["theirs_version"],
    });
    stale(choice.clone()).await;
    choice["theirs_version"] = deleted["theirs_version"].clone();
    session.post("resolve", choice).await.ok();
    session.commit("Keep ours").await.ok();
    assert_eq!(remote.read("other.typ").unwrap(), "Ada's other.\n");
}

/// Only a conflict can be settled. Where the session's and main's changes to
/// a file merge cleanly, "keep mine" would silently drop main's.
#[tokio::test]
async fn a_file_without_a_conflict_cannot_be_settled() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    let started = session.view().await["base_commit"].clone();

    // Different lines of main.typ: no conflict.
    session
        .write("main.typ", "= Ada's title\n\nOne.\n\nTwo.\n")
        .await
        .ok();
    let pushed = remote.push(
        "Outside",
        &[("main.typ", "= Title\n\nOne.\n\nMain's two.\n")],
    );
    // Seen by the server once the session is compared against something newer.
    let followed =
        support::eventually(async || session.view().await["base_commit"] != started).await;
    assert!(followed, "the session never took the push");
    assert_eq!(session.view().await["conflicts"], json!([]));

    for file in ["main.typ", "other.typ", "nope.typ"] {
        for side in ["mine", "theirs"] {
            let refused = session
                .resolve(file, side)
                .await
                .refused(StatusCode::CONFLICT);
            assert_eq!(refused["stale"], true, "{side} of {file}");
        }
    }
    session.commit("Both").await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
    assert_eq!(
        remote.read("main.typ").unwrap(),
        "= Ada's title\n\nOne.\n\nMain's two.\n"
    );
    assert_eq!(remote.parents(remote.head()), [pushed]);
}

/// The session renames a file and edits it while main edits the same line
/// under the old name: one conflict, with both versions, that can be
/// settled every way there is, and that the history records. A file main deleted
/// is one with nothing on main's side.
#[tokio::test]
async fn a_conflict_in_a_renamed_file_is_one_conflict_under_its_new_name() {
    let app = App::start().await;
    let text = |line: &str| format!("= Title\n\nOne.\n\nTwo.\n\n{line}\n\nThree.\n\nFour.\n");
    let started = text("Start.");
    let files = [
        ("a.typ", started.as_str()),
        ("b.typ", started.as_str()),
        ("c.typ", started.as_str()),
        ("gone.typ", started.as_str()),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let (mine, theirs) = (text("Mine."), text("Theirs."));

    for (from, to) in [
        ("a.typ", "a2.typ"),
        ("b.typ", "b2.typ"),
        ("c.typ", "c2.typ"),
        ("gone.typ", "gone2.typ"),
    ] {
        session.rename(from, to).await.ok();
        session.write(to, mine.as_str()).await.ok();
    }
    remote.push_as(
        "Outsider",
        "Theirs",
        &[("a.typ", &theirs), ("b.typ", &theirs), ("c.typ", &theirs)],
    );
    remote.delete("Delete", "gone.typ");

    session.conflict("c2.typ").await;
    let view = session.view().await;
    let renamed = ["a2.typ", "b2.typ", "c2.typ", "gone2.typ"];
    assert_eq!(support::names(&view["conflicts"]), renamed);
    let found = &view["conflicts"][0];
    assert_eq!(text_of(found, "mine"), mine);
    assert_eq!(text_of(found, "theirs"), theirs);
    // Only the line both edited clashes, as compared with the original.
    let parts = found["parts"].as_array().unwrap();
    assert_eq!(parts.iter().filter(|p| p["kind"] == "clash").count(), 1);

    session.resolve("a2.typ", "theirs").await.ok();
    session.resolve("b2.typ", "mine").await.ok();
    session.resolve("gone2.typ", "mine").await.ok();
    let both = text("Both.");
    let version = &view["conflicts"][2]["theirs_version"];
    merged(&session, "c2.typ", &both, version).await.ok();
    assert_eq!(session.view().await["conflicts"], json!([]));

    // Only one of them: the commit still records both sides. It is chosen by both
    // names, as main's versions are all the same and don't tell which file moved here.
    let chosen = session.commit_only("Mine", &["b.typ", "b2.typ"]).await;
    assert!(chosen.json()["commit"].is_string());
    let history = ada.log("docs", "commit", "path=b2.typ").await;
    let resolved = &history[0]["resolved"];
    assert_eq!(resolved["paths"], json!(["b2.typ"]));
    assert_eq!(resolved["theirs_by"], json!(["Outsider"]));
    assert_eq!(remote.read("b2.typ").unwrap(), mine);
    assert_eq!(remote.read("b.typ"), None);

    session.commit("The rest").await.ok();
    assert_eq!(remote.read("a2.typ").unwrap(), theirs);
    assert_eq!(remote.read("c2.typ").unwrap(), both);
    assert_eq!(remote.read("gone2.typ").unwrap(), mine);
    for old in ["a.typ", "c.typ", "gone.typ"] {
        assert_eq!(remote.read(old), None, "{old} is back");
    }
    assert_eq!(session.view().await["changes"], json!([]));
}

/// The other way round: main renames the file the session edits.
#[tokio::test]
async fn a_conflict_with_a_file_main_renamed_is_listed_once() {
    let app = App::start().await;
    let text = |line: &str| format!("= Title\n\nOne.\n\nTwo.\n\n{line}\n\nThree.\n\nFour.\n");
    let started = text("Start.");
    let remote = app.workspace("docs", &[("a.typ", &started)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("a.typ", text("Mine.")).await.ok();
    remote.rename("a.typ", "moved.typ", &text("Theirs."));

    let found = session.conflict("moved.typ").await;
    assert_eq!(text_of(&found, "mine"), text("Mine."));
    assert_eq!(text_of(&found, "theirs"), text("Theirs."));
    let view = session.view().await;
    assert_eq!(support::names(&view["conflicts"]), ["moved.typ"]);
    session.resolve("moved.typ", "mine").await.ok();
    session.commit("Keep mine").await.ok();
    assert_eq!(remote.read("a.typ"), None);
    assert_eq!(remote.read("moved.typ").unwrap(), text("Mine."));
}

/// Loading the session while it is half way through following main shows it as
/// it was, then as it is after: only its own changes, and only what conflicts.
#[tokio::test]
async fn a_session_loaded_while_it_follows_main_shows_no_false_conflict() {
    let app = App::start().await;
    let text = |line: &str| format!("= Title\n\nOne.\n\nTwo.\n\n{line}\n\nThree.\n\nFour.\n");
    let started = text("Start.");
    let remote = app.workspace("docs", &[("a.typ", &started)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("a.typ", text("Mine.")).await.ok();

    let held = app.hold_sessions().await;
    let head = remote.rename("a.typ", "moved.typ", &text("Theirs."));
    let open_commits = || {
        let refs = app.path().join("data/repos");
        let repo = std::fs::read_dir(refs).unwrap().next().unwrap().unwrap();
        let repo = git2::Repository::open_bare(repo.path()).unwrap();
        repo.references_glob("refs/editor/open/*").unwrap().count()
    };
    // The new open commit is made, but isn't the session's yet.
    assert!(support::eventually(async || open_commits() == 2).await);
    let during = session.view().await;
    assert_ne!(during["main_commit"], head.to_string());
    assert_eq!(support::names(&during["files"]), ["a.typ"]);
    assert_eq!(during["conflicts"], json!([]));
    assert_eq!(support::names(&during["changes"]), ["a.typ"]);
    let list = async || ada.get("/api/w/docs").await.json()["sessions"][0]["changed"].clone();
    assert_eq!(list().await, json!(["a.typ"]));

    drop(held);
    let mut after = Value::Null;
    let followed = support::eventually(async || {
        after = session.view().await;
        after["main_commit"] == head.to_string()
    });
    assert!(followed.await, "the session never followed main");
    assert_eq!(support::names(&after["files"]), ["moved.typ"]);
    assert_eq!(support::names(&after["conflicts"]), ["moved.typ"]);
    assert_eq!(support::names(&after["changes"]), ["moved.typ"]);
    assert_eq!(list().await, json!(["moved.typ"]));
    let before = session.get("base/moved.typ").await;
    assert_eq!(before.ok().text(), text("Start."));
}

/// The session's folder is kept over a file main has by that name. Committing
/// only one file of the folder replaces main's file and records the conflict.
#[tokio::test]
async fn one_file_of_a_folder_kept_over_a_file_can_be_committed() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("notes/a.typ", "A.\n").await.ok();
    session.write("notes/b.typ", "B.\n").await.ok();
    remote.push("A file", &[("notes", "Main's.\n")]);
    session.conflict("notes").await;
    session.resolve("notes", "mine").await.ok();

    assert!(session.commit_only("A", &["notes/a.typ"]).await.json()["commit"].is_string());
    assert_eq!(remote.read("notes/a.typ").unwrap(), "A.\n");
    assert_eq!(remote.read("notes/b.typ"), None);
    // The session's side has the file that nobody committed yet, so it waits for that.
    assert_eq!(remote.parents(remote.head()).len(), 1);
    session.commit("B").await.ok();
    let sides = remote.parents(remote.head());
    assert_eq!(sides.len(), 2);
    assert_eq!(remote.read_at(sides[1], "notes/a.typ").unwrap(), "A.\n");
    assert_eq!(remote.read_at(sides[1], "notes/b.typ").unwrap(), "B.\n");
    assert_eq!(session.read("notes/b.typ").await.text(), "B.\n");
}

/// The same with a file that was moved into the folder: choosing it takes
/// both its old name and main's file along.
#[tokio::test]
async fn a_file_moved_into_a_folder_kept_over_a_file_can_be_committed_alone() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("main.typ", "notes/main.typ").await.ok();
    session.write("extra.typ", "Left out.\n").await.ok();
    remote.push("A file", &[("notes", "Main's.\n")]);
    session.conflict("notes").await;
    session.resolve("notes", "mine").await.ok();

    assert!(
        session
            .commit_only("Move", &["notes/main.typ"])
            .await
            .json()["commit"]
            .is_string()
    );
    assert!(remote.read("notes/main.typ").is_some());
    assert_eq!(remote.read("main.typ"), None);
    assert_eq!(remote.read("extra.typ"), None);
    assert_eq!(remote.parents(remote.head()).len(), 2);
    assert_eq!(session.changes().await, ["extra.typ"]);
}

/// Moving a file away and putting a folder in its place: committing a file of
/// that folder takes the move along, so the moved file is never missing.
#[tokio::test]
async fn a_file_put_where_a_moved_file_was_is_committed_with_the_move() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("notes", "Notes.\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("notes", "archive.typ").await.ok();
    session.write("notes/a.typ", "A.\n").await.ok();
    session.write("notes/b.typ", "B.\n").await.ok();

    session.commit_only("A", &["notes/a.typ"]).await.ok();
    assert_eq!(remote.read("notes/a.typ").unwrap(), "A.\n");
    assert_eq!(remote.read("archive.typ").unwrap(), "Notes.\n");
    assert_eq!(remote.read("notes/b.typ"), None);
}

/// Settling two conflicts can take the session's side back to before a folder
/// became a file. A file deleted here isn't shown as that folder.
#[tokio::test]
async fn a_deleted_file_that_was_a_folder_once_is_missing_from_the_sessions_side() {
    let app = App::start().await;
    let files = &[("main.typ", "= Main\n"), ("notes/old.typ", "Old.\n")];
    let remote = app.workspace("docs", files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    remote.delete("No folder", "notes/old.typ");
    remote.push(
        "A file",
        &[("main.typ", "= Theirs\n"), ("notes", "File.\n")],
    );
    session.saved("notes", "File.\n").await;
    session.remove("notes").await.ok();
    remote.push("Edit", &[("notes", "Edited.\n")]);
    session.conflict("notes").await;
    session.resolve("notes", "mine").await.ok();
    session.resolve("main.typ", "mine").await.ok();
    session.commit("Mine").await.ok();

    let sides = remote.parents(remote.head());
    assert_eq!(sides.len(), 2);
    assert_eq!(remote.read_at(sides[1], "main.typ").unwrap(), "= Mine\n");
    assert_eq!(remote.read_at(sides[1], "notes/old.typ"), None);
}

/// The text of a file that can be told apart from others, with `line` in it.
fn page(name: &str, line: &str) -> String {
    let rows = (1..9).map(|n| format!("{name} {n}.\n"));
    rows.chain([format!("{line}\n")]).collect()
}

/// Our side goes to main with the first commit that leaves nothing uncommitted
/// in its file, wherever that was moved meanwhile, by main or here.
#[tokio::test]
async fn a_settled_side_waits_for_its_file_through_moves() {
    let app = App::start().await;
    let files = [("a.typ", page("A", "Start.")), ("b.typ", page("B", ""))];
    let files = files.each_ref().map(|(path, text)| (*path, text.as_str()));
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mine = page("A", "Mine.");
    session.write("a.typ", mine.as_str()).await.ok();
    remote.push("Theirs", &[("a.typ", &page("A", "Theirs."))]);
    session.conflict("a.typ").await;
    session.resolve("a.typ", "mine").await.ok();

    let head = remote.rename("a.typ", "main/a.typ", &page("A", "Theirs."));
    support::eventually(async || session.view().await["main_commit"] == head.to_string()).await;
    session.rename("main/a.typ", "ours.typ").await.ok();
    session.write("b.typ", page("B", "Changed.")).await.ok();

    session.commit_only("Other", &["b.typ"]).await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
    session.commit("Its file").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(remote.read_at(parents[1], "a.typ").unwrap(), mine);
    let history = ada.log("docs", "commit", "path=ours.typ").await;
    let resolved = &history[0]["resolved"];
    assert_eq!(resolved["paths"], json!(["ours.typ"]));
    assert_eq!(resolved["ours"]["ours.typ"]["path"], "a.typ");
    let theirs = &resolved["theirs"]["ours.typ"];
    // Where the conflict was, before main moved it.
    assert_eq!(theirs["path"], "a.typ");
    let commit = theirs["commit"].as_str().unwrap();
    let text = ada.saved_file("docs", commit, "a.typ").await;
    assert_eq!(text, page("A", "Theirs."));
    assert_eq!(resolved["ours_by"], json!(["Ada"]));

    // It goes there once.
    session.write("ours.typ", page("A", "Later.")).await.ok();
    session.commit("Later").await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
}

/// One commit takes the sides of several conflicts, also of two in one file,
/// without more than two parents anywhere.
#[tokio::test]
async fn several_settled_sides_are_joined() {
    let app = App::start().await;
    let files = [("a.typ", "A.\n"), ("b.typ", "B.\n"), ("c.typ", "C.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    for (path, _) in files {
        session.write(path, format!("My {path}\n")).await.ok();
        remote.push("Theirs", &[(path, &format!("Their {path}\n"))]);
        session.conflict(path).await;
        session.resolve(path, "mine").await.ok();
    }
    // Settled again after another push: the first side is from before anyone settled it.
    session.write("a.typ", "Touched up\n").await.ok();
    remote.push("Theirs", &[("a.typ", "Their second\n")]);
    session.conflict("a.typ").await;
    session.resolve("a.typ", "mine").await.ok();

    session.commit("All").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    for (path, _) in files {
        let side = remote.read_at(parents[1], path);
        assert_eq!(side.unwrap(), format!("My {path}\n"));
    }
    assert_eq!(remote.read("a.typ").unwrap(), "Touched up\n");
    let settled = ada.log("docs", "commit", "path=a.typ").await;
    let side = &settled[0]["resolved"]["ours"]["a.typ"];
    let side = side["commit"].as_str().unwrap();
    assert_eq!(ada.saved_file("docs", side, "a.typ").await, "My a.typ\n");
    let mut below = vec![parents[1]];
    while let Some(commit) = below.pop() {
        let parents = remote.parents(commit);
        assert!(parents.len() <= 2);
        below.extend(parents);
    }
    let history = ada.log("docs", "commit", "path=b.typ").await;
    assert_eq!(history[0]["resolved"]["paths"], json!(["b.typ"]));
}

/// Our side of a settled conflict goes along too if the file is discarded later.
#[tokio::test]
async fn a_side_goes_with_the_next_commit_once_its_file_is_discarded() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    remote.push("Theirs", &[("main.typ", "= Theirs\n")]);
    session.conflict("main.typ").await;
    let kept = session.resolve("main.typ", "mine").await.json();
    // Nothing was replaced, so there is no saved copy to list.
    assert_eq!(kept["saved"], Value::Null);
    assert!(ada.log("docs", "saved", "").await.is_empty());

    session.write("new.typ", "New.\n").await.ok();
    session.commit_only("New", &["new.typ"]).await.ok();
    assert_eq!(remote.parents(remote.head()).len(), 1);
    let main = json!({ "path": "main.typ" });
    session.post("discard", main).await.ok();
    // By itself it is nothing to commit.
    assert_eq!(
        session.commit("Nothing").await.json()["commit"],
        Value::Null
    );
    session.write("new.typ", "Newer.\n").await.ok();
    session.commit("Newer").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(remote.read_at(parents[1], "main.typ").unwrap(), "= Mine\n");
    assert_eq!(remote.read("main.typ").unwrap(), "= Theirs\n");
}

/// A force push takes the commit that a conflict was with off main. Our side
/// is on top of that commit, and doesn't bring it back.
#[tokio::test]
async fn a_settled_side_does_not_undo_a_force_push() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let start = remote.head();
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    remote.push("Theirs", &[("main.typ", "= Theirs\n")]);
    session.conflict("main.typ").await;
    session.resolve("main.typ", "mine").await.ok();
    remote.force(start);
    let is_back = async || session.view().await["main_commit"] == start.to_string();
    assert!(support::eventually(is_back).await);
    // Main took its change back, which is another conflict.
    session.conflict("main.typ").await;
    session.resolve("main.typ", "mine").await.ok();
    session.commit("Mine").await.ok();
    let parents = remote.parents(remote.head());
    assert_eq!(parents.len(), 2);
    assert_eq!(parents[0], start);
    assert_eq!(remote.parents(parents[1]), [start]);
}

/// A folder settled over our file and then a conflict in it: both originals
/// can still be read, though no commit can have a file and a folder at one name.
#[tokio::test]
async fn sides_that_cannot_be_together_can_both_be_read() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("notes", "My file\n").await.ok();
    remote.push("Folder", &[("notes/a.typ", "A.\n")]);
    session.conflict("notes").await;
    session.resolve("notes", "theirs").await.ok();
    session.write("notes/a.typ", "My a\n").await.ok();
    remote.push("Theirs", &[("notes/a.typ", "Their a\n")]);
    session.conflict("notes/a.typ").await;
    session.resolve("notes/a.typ", "mine").await.ok();
    session.commit("Both").await.ok();

    let history = ada.log("docs", "commit", "").await;
    let ours = &history[0]["resolved"]["ours"];
    for (path, text) in [("notes", "My file\n"), ("notes/a.typ", "My a\n")] {
        let side = ours[path]["commit"].as_str().unwrap();
        assert_eq!(ada.saved_file("docs", side, path).await, text);
    }
}

/// Settled with main's version, a file can still be followed to its new name
/// when nothing of ours is in it any more.
#[tokio::test]
async fn a_file_settled_with_mains_version_keeps_its_side_when_renamed() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("intro.typ", "Start\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("intro.typ", "Entirely mine\n").await.ok();
    remote.push("Theirs", &[("intro.typ", "Another text of theirs\n")]);
    session.conflict("intro.typ").await;
    session.resolve("intro.typ", "theirs").await.ok();
    session.rename("intro.typ", "preface.typ").await.ok();
    session.commit("Rename").await.ok();

    let history = ada.log("docs", "commit", "path=preface.typ").await;
    let side = &history[0]["resolved"]["ours"]["preface.typ"];
    assert_eq!(side["path"], "intro.typ");
    let commit = side["commit"].as_str().unwrap();
    let kept = ada.saved_file("docs", commit, "intro.typ").await;
    assert_eq!(kept, "Entirely mine\n");
}

/// Main's side is what the conflict was with, also when an earlier commit
/// already put a part of our folder in its place.
#[tokio::test]
async fn mains_side_is_known_after_a_part_was_committed() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("notes", "Notes\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("notes").await.ok();
    session.write("notes/a.typ", "A\n").await.ok();
    session.write("notes/b.typ", "B\n").await.ok();
    let theirs = remote.push("Theirs", &[("notes", "Their notes\n")]);
    session.conflict("notes").await;
    session.resolve("notes", "mine").await.ok();
    session.commit_only("Part", &["notes/a.typ"]).await.ok();
    session.commit("Rest").await.ok();

    let history = ada.log("docs", "commit", "").await;
    let settled = history.iter().find(|e| !e["resolved"].is_null()).unwrap();
    let side = &settled["resolved"]["theirs"]["notes"];
    assert_eq!(side["commit"], theirs.to_string());
    let text = ada.saved_file("docs", &theirs.to_string(), "notes").await;
    assert_eq!(text, "Their notes\n");
    assert_eq!(settled["resolved"]["theirs_by"], json!(["Someone Else"]));
}

/// Our folder is what was settled, also when a file in it is like main's file.
#[tokio::test]
async fn a_folder_kept_over_a_file_is_what_was_settled() {
    let app = App::start().await;
    let start = page("Notes", "Start.");
    let remote = app.workspace("docs", &[("notes", start.as_str())]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("notes").await.ok();
    session.write("notes/a.typ", "Something else\n").await.ok();
    let theirs = page("Notes", "Theirs.");
    session.write("notes/b.typ", theirs.as_str()).await.ok();
    remote.push("Theirs", &[("notes", &theirs)]);
    session.conflict("notes").await;
    session.resolve("notes", "mine").await.ok();
    session.commit("Mine").await.ok();

    let history = ada.log("docs", "commit", "").await;
    assert_eq!(history[0]["resolved"]["paths"], json!(["notes"]));
}

/// Main moves a link that we replaced with a file: ours stays where it is, and so
/// do those editing it, when the link is settled as deleted.
#[tokio::test]
async fn a_file_put_where_a_link_was_stays_when_main_moves_the_link() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let without = remote.head();
    let moved = remote.link("Link", "moved.typ", "main.typ");
    remote.commit_tree_of("Without", without);
    remote.link("Link", "other.typ", "main.typ");
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("other.typ").await.ok();
    session.write("other.typ", "Ours.\n").await.ok();
    let mut live = session.live().await;
    live.open("other.typ").await;

    remote.commit_tree_of("Move", moved);
    session.conflict("moved.typ").await;
    session.resolve("moved.typ", "mine").await.ok();
    live.append("other.typ", "More.\n").await;
    session.saved("other.typ", "Ours.\nMore.\n").await;
}
