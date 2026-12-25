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
    let (mut app, _daemon) = Daemon::start(&[]).await;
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

    // What was kept to recognise them goes as the server starts again.
    let sent = |app: &App| {
        let clones = std::fs::read_dir(app.path().join("data/repos")).unwrap();
        let clone = clones.map(|clone| clone.unwrap().path()).next().unwrap();
        let repo = git2::Repository::open_bare(clone).unwrap();
        repo.references_glob("refs/editor/sent/*").unwrap().count()
    };
    assert_eq!(sent(&app), 2);
    app.crash();
    app.restart().await;
    assert_eq!(sent(&app), 0);
}

/// The second is asked for while the first is on its way, and has what was
/// there then, not what was there when its turn came.
#[tokio::test]
async fn a_commit_that_waits_for_another_has_what_was_there_when_asked_for() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let (ada, bob) = (app.staff("ada").await, app.staff("bob").await);
    let session = ada.start_session("docs").await;
    let theirs = bob.session("docs", &session.id);
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "One").await;
    session.saved("main.typ", "= Title\nOne").await;

    remote.hook("pre-receive", SLOW);
    let second = async {
        assert!(is_pushing(&app).await);
        a.append("main.typ", " two").await;
        assert!(a.until(|a| a.unsent("main.typ") == 0).await);
        let typing = async {
            tokio::time::sleep(PROMPT).await;
            a.append("main.typ", " three").await;
        };
        tokio::join!(theirs.commit("Second"), typing).0
    };
    let (first, second) = tokio::join!(session.commit("First"), second);
    let (first, second) = (made(first), made(second));

    let at = |commit: &str| remote.read_at(commit.parse().unwrap(), "main.typ").unwrap();
    assert_eq!(at(&first), "= Title\nOne");
    assert_eq!(at(&second), "= Title\nOne two");
    assert_eq!(messages(&remote).len(), 3);
    a.shows("main.typ", "= Title\nOne two three").await;
    assert_eq!(session.changes().await, ["main.typ"]);
    assert_eq!(session.view().await["conflicts"], json!([]));

    remote.hook("pre-receive", "#!/bin/sh\n");
    made(session.commit("The rest").await);
    assert_eq!(at(&remote.head().to_string()), "= Title\nOne two three");
}

/// Someone else renames a file that a commit on its way has much less of: what
/// is typed meanwhile follows it to its new name.
#[tokio::test]
async fn typing_during_a_commit_follows_a_rename_on_the_branch() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let lines = |range: std::ops::Range<u32>| -> String {
        range.map(|i| format!("Line number {i}.\n")).collect()
    };
    let files = [("main.typ", "= Title\n"), ("old.typ", &lines(0..10))];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = session.live().await;
    a.open("old.typ").await;
    let kept = lines(0..4);
    a.remove("old.typ", kept.len() as u32, lines(4..10).len() as u32)
        .await;
    session.saved("old.typ", &kept).await;

    remote.hook("pre-receive", SLOW);
    let meanwhile = async {
        assert!(is_pushing(&app).await);
        remote.rename("old.typ", "new.typ", &(lines(20..30) + &lines(0..10)));
        a.append("old.typ", "Typed.\n").await;
    };
    let (answer, ()) = tokio::join!(session.commit("Shorten"), meanwhile);
    made(answer);

    let committed = lines(20..30) + &kept;
    assert_eq!(remote.read("new.typ").unwrap(), committed);
    assert_eq!(remote.read("old.typ"), None);
    let view = session.view().await;
    assert_eq!(view["conflicts"], json!([]), "{view}");
    assert_eq!(session.changes().await, ["new.typ"]);
    a.shows("old.typ", &(committed + "Typed.\n")).await;
}

/// The branch got a new file from a commit nobody heard back about, and the
/// session has renamed it since: the old name goes with the new one.
#[tokio::test]
async fn a_file_renamed_after_a_lost_commit_is_not_there_twice() {
    let settings = [("GIT_TIMEOUT_SECS", "1"), ("SYNC_INTERVAL_SECS", "600")];
    let (app, daemon) = Daemon::start(&settings).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("draft.typ", "= A new file\n").await.ok();
    remote.hook("reference-transaction", GOES_SILENT);
    let unknown = session.commit("Add").await;
    unknown.refused(StatusCode::BAD_GATEWAY);
    session.rename("draft.typ", "final.typ").await.ok();

    daemon.resume();
    made(session.commit_only("Rename", &["final.typ"]).await);
    assert_eq!(remote.read("final.typ").unwrap(), "= A new file\n");
    assert_eq!(remote.read("draft.typ"), None);
    assert!(session.changes().await.is_empty());
}

/// The same where someone here makes a folder with that name meanwhile.
#[tokio::test]
async fn a_rename_on_the_branch_leaves_a_folder_made_during_a_commit() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let text: String = (0..10).map(|i| format!("Line number {i}.\n")).collect();
    let files = [("main.typ", "= Title\n"), ("draft.typ", &text)];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mine = format!("{text}Mine.\n");
    session.write("draft.typ", mine.clone()).await.ok();

    remote.hook("pre-receive", SLOW);
    let meanwhile = async {
        assert!(is_pushing(&app).await);
        remote.rename("draft.typ", "chapter.typ", &text);
        session
            .write("chapter.typ/notes.typ", "Notes.\n")
            .await
            .ok();
    };
    let (answer, ()) = tokio::join!(session.commit("Mine"), meanwhile);
    made(answer);
    assert_eq!(remote.read("chapter.typ").unwrap(), mine);
    let notes = session.read("chapter.typ/notes.typ").await.text();
    assert_eq!(notes, "Notes.\n", "{}", session.view().await);
}

/// Many commits asked for during one push each have their own file, and take
/// no longer for being many.
#[tokio::test]
async fn many_commits_can_wait_for_one() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let paths: Vec<String> = (0..16).map(|i| format!("{i}.typ")).collect();
    for path in &paths {
        session.write(path, "Mine.\n").await.ok();
    }

    remote.hook(
        "pre-receive",
        "#!/bin/sh\n[ -e started ] || { touch started; sleep 2; }\n",
    );
    let commits = paths.iter().map(async |path| {
        made(session.commit_only(path, &[path.as_str()]).await);
    });
    tokio::time::timeout(
        Duration::from_secs(30),
        futures_util::future::join_all(commits),
    )
    .await
    .expect("every commit gets in");
    assert_eq!(messages(&remote).len(), 17);
    assert!(session.changes().await.is_empty());
}
