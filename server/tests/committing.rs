//! What people do while a commit is on its way to the repository, and what
//! becomes of a commit whose answer is lost.

mod support;

use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;
use support::{App, Remote, daemon::Daemon, eventually};

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n"), ("other.typ", "One.\nTwo.\n")];
/// How long the repository takes over a slow push, and far less than that.
const SLOW: &str = "#!/bin/sh\ntouch started\nsleep 3\n";
const PROMPT: Duration = Duration::from_secs(1);
/// The push gets in, and then the connection breaks before it says so.
const LOSES_THE_ANSWER: &str = "#!/bin/sh\n\
    [ \"$1\" = committed ] && grep -q refs/heads/main && kill -9 $PPID\nexit 0\n";
/// The push gets in, and then the repository goes silent, for that push and for all others.
const GOES_SILENT: &str = "#!/bin/sh\n\
    [ \"$1\" = committed ] && grep -q refs/heads/main && [ ! -e silent ] && touch silent && kill -STOP 0\n\
    exit 0\n";

/// Whether a push has reached the repository, which is taking its time over it.
async fn is_pushing(app: &App) -> bool {
    let started = app.path().join("remotes/bmt/docs/started");
    eventually(async || started.exists()).await
}

fn made(answer: support::Answer) -> String {
    let answer = answer.ok().json();
    answer["commit"].as_str().expect("a commit").to_owned()
}

fn messages(remote: &Remote) -> Vec<String> {
    remote.log().into_iter().map(|c| c.message).collect()
}

/// A commit has what was there when it was asked for. Everyone goes on typing
/// meanwhile, and that stays in the session, on the same line even.
#[tokio::test]
async fn typing_goes_through_during_a_slow_commit_and_stays_uncommitted() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let (ada, bob) = (app.staff("ada").await, app.staff("bob").await);
    let session = ada.start_session("docs").await;
    let theirs = bob.session("docs", &session.id);
    let (mut a, mut b) = (session.live().await, theirs.live().await);
    a.open("main.typ").await;
    b.open("main.typ").await;
    a.append("main.typ", "Committed").await;
    b.shows("main.typ", "= Title\nCommitted").await;

    remote.hook("pre-receive", SLOW);
    let typing = async {
        assert!(is_pushing(&app).await);
        let there = async {
            b.append("main.typ", " and typed").await;
            a.shows("main.typ", "= Title\nCommitted and typed").await;
            a.insert("main.typ", 2, "My ").await;
            b.shows("main.typ", "= My Title\nCommitted and typed").await;
        };
        tokio::time::timeout(PROMPT, there)
            .await
            .expect("typing doesn't wait for the push");
        assert_eq!(remote.read("main.typ").unwrap(), "= Title\n");
        // This saves the typed text too, so the session moves on under the commit.
        theirs.write("other.typ", "One.\nTwo.\nThree.\n").await.ok();
    };
    let (answer, ()) = tokio::join!(session.commit("Slow"), typing);

    assert_eq!(made(answer), remote.head().to_string());
    assert_eq!(remote.read("main.typ").unwrap(), "= Title\nCommitted");
    assert_eq!(remote.read("other.typ").unwrap(), "One.\nTwo.\n");
    assert_eq!(session.changes().await, ["main.typ", "other.typ"]);
    assert_eq!(session.view().await["conflicts"], json!([]));
    a.shows("main.typ", "= My Title\nCommitted and typed").await;

    remote.hook("pre-receive", "#!/bin/sh\n");
    made(session.commit("The rest").await);
    assert_eq!(
        remote.read("main.typ").unwrap(),
        "= My Title\nCommitted and typed"
    );
    assert_eq!(messages(&remote).len(), 3);
}

#[tokio::test]
async fn typing_goes_through_while_the_repository_never_answers() {
    let (app, daemon) = Daemon::start(&[("GIT_TIMEOUT_SECS", "3")]).await;
    let remote = app.workspace("docs", FILES).await;
    let (ada, bob) = (app.staff("ada").await, app.staff("bob").await);
    let session = ada.start_session("docs").await;
    let theirs = bob.session("docs", &session.id);
    let (mut a, mut b) = (session.live().await, theirs.live().await);
    a.open("main.typ").await;
    b.open("main.typ").await;
    a.append("main.typ", "Mine").await;
    b.shows("main.typ", "= Title\nMine").await;

    daemon.pause();
    let typing = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let there = async {
            b.append("main.typ", " and typed").await;
            a.shows("main.typ", "= Title\nMine and typed").await;
        };
        tokio::time::timeout(PROMPT, there)
            .await
            .expect("typing doesn't wait for the repository");
    };
    let (answer, ()) = tokio::join!(session.commit("Hung"), typing);
    answer.refused(StatusCode::BAD_GATEWAY);
    assert_eq!(
        session.read("main.typ").await.text(),
        "= Title\nMine and typed"
    );

    daemon.resume();
    made(session.commit("Again").await);
    assert_eq!(remote.read("main.typ").unwrap(), "= Title\nMine and typed");
}

/// Someone else's push gets in first, so the commit is made again: of the text
/// from when it was asked for, not of what was typed since.
#[tokio::test]
async fn a_commit_made_again_leaves_out_what_was_typed_since() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("other.typ").await;
    a.append("other.typ", "Mine").await;
    session.rename("main.typ", "start.typ").await.ok();

    remote.hook("pre-receive", SLOW);
    let meanwhile = async {
        assert!(is_pushing(&app).await);
        remote.push("Theirs", &[("other.typ", "One, by them.\nTwo.\n")]);
        a.append("other.typ", " and typed").await;
    };
    let commit = session.commit_only("Mine", &["other.typ"]);
    let (answer, ()) = tokio::join!(commit, meanwhile);

    assert_eq!(made(answer), remote.head().to_string());
    assert_eq!(
        remote.read("other.typ").unwrap(),
        "One, by them.\nTwo.\nMine"
    );
    assert_eq!(messages(&remote)[..2], ["Mine", "Theirs"]);
    a.shows("other.typ", "One, by them.\nTwo.\nMine and typed")
        .await;
    assert_eq!(session.view().await["conflicts"], json!([]));
    assert_eq!(session.changes().await, ["other.typ", "start.typ"]);
}

/// What was typed over the same line as someone else's push during the commit
/// is a conflict, not an undoing of their change.
#[tokio::test]
async fn typing_over_a_push_during_a_commit_is_a_conflict() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("other.typ").await;
    a.append("other.typ", "Mine\n").await;

    remote.hook("pre-receive", SLOW);
    let meanwhile = async {
        assert!(is_pushing(&app).await);
        remote.push("Theirs", &[("other.typ", "One, by them.\nTwo.\n")]);
        a.insert("other.typ", 3, ", by me").await;
    };
    let (answer, ()) = tokio::join!(session.commit("Mine"), meanwhile);
    made(answer);
    assert_eq!(
        remote.read("other.typ").unwrap(),
        "One, by them.\nTwo.\nMine\n"
    );
    let view = session.view().await;
    assert_eq!(view["conflicts"].as_array().unwrap().len(), 1, "{view}");
}

#[tokio::test]
async fn a_commit_whose_answer_is_lost_is_reported_as_made() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();

    remote.hook("reference-transaction", LOSES_THE_ANSWER);
    assert_eq!(
        made(session.commit("Mine").await),
        remote.head().to_string()
    );
    assert_eq!(messages(&remote), ["Mine", "Initial files"]);
    assert!(session.changes().await.is_empty());
}

/// Nobody can say yet whether the commit went in. Committing again finds out.
#[tokio::test]
async fn a_commit_found_later_is_reported_by_committing_again() {
    let settings = [("GIT_TIMEOUT_SECS", "1"), ("SYNC_INTERVAL_SECS", "600")];
    let (app, daemon) = Daemon::start(&settings).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();

    remote.hook("reference-transaction", GOES_SILENT);
    let unknown = session.commit("Mine").await;
    let unknown = unknown.refused(StatusCode::BAD_GATEWAY);
    let error = unknown["error"].as_str().unwrap();
    assert!(error.contains("isn't known yet"), "{error}");

    daemon.resume();
    let again = session.commit_only("Mine", &["main.typ"]).await;
    assert_eq!(made(again), remote.head().to_string());
    assert_eq!(messages(&remote), ["Mine", "Initial files"]);
    assert!(session.changes().await.is_empty());
}

/// The same with more typed since, and the server dying before it finds out:
/// the session follows the branch as after any push, and only that is left.
#[tokio::test]
async fn a_commit_found_after_a_crash_leaves_only_what_was_typed_since() {
    let settings = [("GIT_TIMEOUT_SECS", "2")];
    let (mut app, daemon) = Daemon::start(&settings).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "Mine").await;
    session.saved("main.typ", "= Title\nMine").await;

    remote.hook("reference-transaction", GOES_SILENT);
    let unknown = session.commit("Mine").await;
    unknown.refused(StatusCode::BAD_GATEWAY);
    a.append("main.typ", " and typed").await;
    session.saved("main.typ", "= Title\nMine and typed").await;
    let before = session.view().await["base_commit"].clone();
    app.crash();
    daemon.resume();
    app.restart().await;

    let followed = eventually(async || session.view().await["base_commit"] != before).await;
    let view = session.view().await;
    assert!(followed, "{view}");
    assert_eq!(view["conflicts"], json!([]));
    assert_eq!(
        session.read("main.typ").await.text(),
        "= Title\nMine and typed"
    );
    made(session.commit("The rest").await);
    assert_eq!(remote.read("main.typ").unwrap(), "= Title\nMine and typed");
    assert_eq!(messages(&remote), ["The rest", "Mine", "Initial files"]);
}

#[tokio::test]
async fn two_commits_at_once_both_get_in() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    session.write("other.typ", "Mine too.\n").await.ok();

    remote.hook("pre-receive", "#!/bin/sh\nsleep 1\n");
    let (one, two) = tokio::join!(
        session.commit_only("One", &["main.typ"]),
        session.commit_only("Two", &["other.typ"]),
    );
    assert_ne!(made(one), made(two));
    assert_eq!(remote.read("main.typ").unwrap(), "= Mine\n");
    assert_eq!(remote.read("other.typ").unwrap(), "Mine too.\n");
    assert_eq!(messages(&remote).len(), 3);
    assert!(session.changes().await.is_empty());
}
