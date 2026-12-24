//! Reverting what a commit did to a file that was edited since. What clashes
//! with those edits is a conflict to settle.

mod support;

use git2::Oid;
use reqwest::StatusCode;
use serde_json::{Value, json};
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

async fn settle(session: &Session<'_>, conflict: &Value, keep: Value) -> support::Answer {
    let mut body = keep;
    for key in ["path", "mine_version", "theirs_version"] {
        body[key] = conflict[key].clone();
    }
    session.post("resolve", body).await
}

fn clashes(conflict: &Value) -> Vec<(&str, &str)> {
    let parts = conflict["parts"].as_array().unwrap().iter();
    let clashes = parts.filter(|part| part["kind"] == "clash");
    let sides = clashes.map(|c| (c["mine"].as_str().unwrap(), c["theirs"].as_str().unwrap()));
    sides.collect()
}

async fn is_settled(session: &Session<'_>) -> bool {
    session.view().await["conflicts"] == json!([])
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
    assert_eq!(
        (&done["changed"], &done["conflict"]),
        (&json!(true), &json!(false))
    );
    session
        .saved("main.typ", &text("One.", "Two.", "Three, later."))
        .await;
    assert!(is_settled(&session).await);
    session.commit("Revert").await.ok();
}

/// Later edits that are committed and ones that aren't clash alike. Until it is
/// settled, the file can't be committed and others can.
#[tokio::test]
async fn a_partly_clashing_revert_takes_back_the_rest() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let files = [("main.typ", &*old), ("other.typ", "Other.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let commit = edit(&remote);
    for is_committed in [true, false] {
        let session = ada.start_session("docs").await;
        let later = text("One, later.", "Two, edited.", "Three, later.");
        session.write("main.typ", &*later).await.ok();
        if is_committed {
            session.commit("Later").await.ok();
        }

        let done = revert(&session, "main.typ", commit).await.json();
        assert_eq!(done["conflict"], true);
        let partly = text("One, later.", "Two.", "Three, later.");
        session.saved("main.typ", &partly).await;
        let conflict = session.conflict("main.typ").await;
        assert_eq!(clashes(&conflict), [("One, later.\n", "One.\n")]);
        assert_eq!(conflict["reverts"]["commit"], commit.to_string());
        assert_eq!(conflict["reverts"]["summary"], "Edit both");

        // A second one can't be told apart from the first.
        revert(&session, "main.typ", commit)
            .await
            .refused(StatusCode::CONFLICT);

        let refused = session.commit("Too early").await;
        let refused = refused.refused(StatusCode::CONFLICT);
        assert_eq!(refused["conflicts"], json!(["main.typ"]));
        let other = format!("Other, committed: {is_committed}.\n");
        session.write("other.typ", &*other).await.ok();
        session.commit_only("Other", &["other.typ"]).await.ok();
        assert_eq!(remote.read("other.typ").unwrap(), other);
        assert_ne!(remote.read("main.typ").unwrap(), partly);
        assert_eq!(
            clashes(&session.conflict("main.typ").await),
            [("One, later.\n", "One.\n")]
        );

        // Text typed since isn't settled away.
        let newer = text("One, later.", "Two.", "Three, newer.");
        session.write("main.typ", &*newer).await.ok();
        let settled = text("One, settled.", "Two.", "Three, newer.");
        let merged = json!({ "keep": "merged", "text": settled });
        settle(&session, &conflict, merged.clone())
            .await
            .refused(StatusCode::CONFLICT);
        let conflict = session.conflict("main.typ").await;
        settle(&session, &conflict, merged).await.ok();
        session.saved("main.typ", &settled).await;
        assert!(is_settled(&session).await);
        session.commit("Settle").await.ok();
        assert_eq!(remote.read("main.typ").unwrap(), settled);
        remote.push(
            "Again",
            &[("main.typ", &text("One, edited.", "Two, edited.", "Three."))],
        );
        session
            .saved("main.typ", &text("One, edited.", "Two, edited.", "Three."))
            .await;
    }
}

/// The file stays as it is, and is listed for its conflict alone. Either side of
/// that can be kept.
#[tokio::test]
async fn a_fully_clashing_revert_changes_nothing_until_it_is_settled() {
    let mut app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, later.", "Three.");
    remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let id = ada.start_session("docs").await.id.clone();
    for (keep, left) in [("mine", &later), ("theirs", &old)] {
        let session = ada.session("docs", &id);
        assert_eq!(
            revert(&session, "main.typ", commit).await.json()["conflict"],
            true
        );
        assert_eq!(session.changes().await, ["main.typ"]);
        app.restart().await;
        let session = ada.session("docs", &id);
        assert_eq!(session.read("main.typ").await.text(), later);
        let conflict = session.conflict("main.typ").await;
        assert_eq!(
            clashes(&conflict),
            [("One, later.\n", "One.\n"), ("Two, later.\n", "Two.\n")]
        );
        settle(&session, &conflict, json!({ "keep": keep }))
            .await
            .ok();
        session.saved("main.typ", left).await;
        assert!(is_settled(&session).await);
    }
    let session = ada.session("docs", &id);
    assert_eq!(session.changes().await, ["main.typ"]);
    session.commit("Revert").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), old);
}

/// It goes with the file when that is renamed, stays when main changes other
/// lines, and ends when the file is typed to match, discarded or restored.
#[tokio::test]
async fn a_waiting_revert_follows_its_file() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let later = text("One, later.", "Two, later.", "Three.");
    let main = remote.push("Later", &[("main.typ", &later)]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let start = async |path: &str| {
        let done = revert(&session, "main.typ", commit).await.json();
        assert_eq!(
            (&done["conflict"], &done["path"]),
            (&json!(true), &json!(path))
        );
    };

    start("main.typ").await;
    session.rename("main.typ", "guide.typ").await.ok();
    let pushed = text("One, later.", "Two, later.", "Three, pushed.");
    remote.push("Three", &[("main.typ", &pushed)]);
    session.saved("guide.typ", &pushed).await;
    let conflict = session.conflict("guide.typ").await;
    assert_eq!(clashes(&conflict).len(), 2);

    let half = text("One.", "Two, later.", "Three, pushed.");
    session.write("guide.typ", half).await.ok();
    let conflict = session.conflict("guide.typ").await;
    assert_eq!(clashes(&conflict), [("Two, later.\n", "Two.\n")]);
    let whole = text("One.", "Two.", "Three, pushed.");
    session.write("guide.typ", whole).await.ok();
    assert!(is_settled(&session).await);

    session.write("guide.typ", &*pushed).await.ok();
    start("guide.typ").await;
    let discard = json!({ "path": "guide.typ" });
    session.post("discard", discard).await.ok();
    assert!(is_settled(&session).await);
    assert_eq!(session.changes().await, [""; 0]);

    start("main.typ").await;
    let restore = json!({ "path": "main.typ", "commit": main.to_string() });
    session.post("restore", restore).await.ok();
    assert!(is_settled(&session).await);
    session.saved("main.typ", &later).await;
}

/// A conflict with main in the same file is settled first.
#[tokio::test]
async fn a_revert_waits_behind_a_conflict_with_main() {
    let app = App::start().await;
    let old = text("One.", "Two.", "Three.");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let commit = edit(&remote);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let later = text("One, later.", "Two, edited.", "Three, later.");
    session.write("main.typ", later).await.ok();
    revert(&session, "main.typ", commit).await.ok();
    let pushed = text("One, edited.", "Two, edited.", "Three, pushed.");
    remote.push("Three", &[("main.typ", &pushed)]);

    let is_mains =
        support::eventually(async || session.conflict("main.typ").await["reverts"] == Value::Null);
    assert!(is_mains.await);
    session.resolve("main.typ", "mine").await.ok();
    let conflict = session.conflict("main.typ").await;
    assert_eq!(clashes(&conflict), [("One, later.\n", "One.\n")]);
    settle(&session, &conflict, json!({ "keep": "theirs" }))
        .await
        .ok();
    assert!(is_settled(&session).await);
}

/// These can't be put together from lines, so it is one side or the other.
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
    revert(&session, "new.typ", added).await.ok();
    let conflict = session.conflict("new.typ").await;
    assert_eq!(conflict["mine"]["text"], "New.\nMore.\n");
    assert_eq!(conflict["theirs"]["kind"], "deleted");
    settle(&session, &conflict, json!({ "keep": "theirs" }))
        .await
        .ok();
    session.read("new.typ").await.expect(StatusCode::NOT_FOUND);

    session.remove("main.typ").await.ok();
    revert(&session, "main.typ", commit).await.ok();
    let conflict = session.conflict("main.typ").await;
    assert_eq!(conflict["mine"]["kind"], "deleted");
    assert_eq!(conflict["theirs"]["text"], old);
    settle(&session, &conflict, json!({ "keep": "theirs" }))
        .await
        .ok();
    session.saved("main.typ", &old).await;
    assert!(is_settled(&session).await);
}
