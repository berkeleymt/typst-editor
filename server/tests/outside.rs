//! What happens to the repository outside the editor.

mod support;

use std::{
    net::TcpStream,
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    time::Duration,
};

use reqwest::StatusCode;
use support::{App, STAFF};

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n"), ("other.typ", "Other.\n")];

/// Git can't hold `feature` and `feature/x` at once, so a copy of the old
/// branch must not get in the way of syncing.
#[tokio::test]
async fn replacing_a_branch_or_tag_with_one_inside_it_does_not_stop_syncing() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    remote.create_ref("refs/heads/feature");
    remote.create_ref("refs/tags/v1");
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    session.commit("Mine").await.ok();

    remote.delete_ref("refs/heads/feature");
    remote.delete_ref("refs/tags/v1");
    remote.create_ref("refs/heads/feature/x");
    remote.create_ref("refs/tags/v1/x");
    remote.push("Outside", &[("new.typ", "New.\n")]);

    session.saved("new.typ", "New.\n").await;
    session.write("main.typ", "= Mine again\n").await.ok();
    session.commit("Mine again").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Mine again\n");
}

#[tokio::test]
async fn a_file_can_be_read_as_it_was_before_the_session_changed_it() {
    let app = App::start().await;
    let remote = app
        .workspace("docs", &[("a.typ", "A\n"), ("b.typ", "B\n")])
        .await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let base = async |file: &str| ada.get(&format!("{}/base/{file}", session.path)).await;

    session.write("a.typ", "Ada's A\n").await.ok();
    session.write("new.typ", "New\n").await.ok();
    assert_eq!(base("a.typ").await.text(), "A\n");
    base("new.typ").await.expect(StatusCode::NOT_FOUND);

    // Outside changes to a file the session changed wait for its commit; others are taken.
    remote.push(
        "Outside",
        &[("a.typ", "Main's A\n"), ("b.typ", "Main's B\n")],
    );
    let followed = support::eventually(async || base("b.typ").await.text() == "Main's B\n").await;
    assert!(followed, "the session never took the push");
    assert_eq!(base("a.typ").await.text(), "A\n");
}

/// Commits dropped from the default branch are dropped from the session too,
/// without touching what the session changed itself.
#[tokio::test]
async fn a_force_push_back_to_an_older_commit_is_followed() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let original = remote.head();
    let mistake = &[("new.typ", "New.\n"), ("other.typ", "Mistake.\n")];

    // Once with nothing changed in the session, once with a change of its own.
    for mine in [None, Some("= Mine\n")] {
        remote.push("Mistake", mistake);
        session.saved("new.typ", "New.\n").await;
        if let Some(text) = mine {
            session.write("main.typ", text).await.ok();
        }
        remote.force(original);
        session.saved("other.typ", "Other.\n").await;
        assert_eq!(session.files().await, ["main.typ", "other.typ"]);
    }

    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
    session.write("other.typ", "Mine too.\n").await.ok();
    assert_eq!(session.view().await["conflicts"], serde_json::json!([]));
    session.commit("Mine").await.ok();
    assert_eq!(remote.parents(remote.head()), [original]);
    assert_eq!(remote.read("new.typ"), None);
    assert_eq!(remote.read("other.typ").unwrap(), "Mine too.\n");
}

/// `git daemon` serving the test's remotes, which can be made to go silent
/// without closing its connections.
struct Daemon(Child);

impl Daemon {
    fn start(app: &App, port: u16) -> Self {
        let remotes = app.path().join("remotes");
        let daemon = Command::new("git")
            .args(["daemon", "--export-all", "--enable=receive-pack"])
            .args(["--listen=127.0.0.1", &format!("--port={port}")])
            .arg(format!("--base-path={}", remotes.display()))
            // Its own process group, so signals reach the children it starts.
            .process_group(0)
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let listening = || TcpStream::connect(("127.0.0.1", port)).is_ok();
        for _ in 0..500 {
            if listening() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(listening(), "git daemon didn't start");
        Self(daemon)
    }

    fn signal(&self, signal: &str) {
        let group = format!("-{}", self.0.id());
        let sent = Command::new("kill").args([signal, "--", &group]).status();
        assert!(sent.unwrap().success());
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.signal("-KILL");
        let _ = self.0.wait();
    }
}

/// People keep working while the remote doesn't answer, and what they do
/// reaches it once it does.
#[tokio::test]
async fn a_remote_that_stops_answering_holds_up_only_commits() {
    let port = support::free_port();
    let base = format!("git://127.0.0.1:{port}/");
    let app = App::start_with(&[("GIT_REMOTE_BASE", &base), ("GIT_TIMEOUT_SECS", "3")]).await;
    let daemon = Daemon::start(&app, port);
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    assert!(
        support::eventually(async || ada.get("/api/w/docs/main").await.status.is_success()).await
    );
    let session = ada.start_session("docs").await;

    daemon.signal("-STOP");
    // Long enough for a sync to be waiting for the remote.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let work = async {
        session.view().await;
        session.write("main.typ", "= Mine\n").await.ok();
        assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
        ada.get("/api/w/docs/log").await.ok();
    };
    tokio::time::timeout(Duration::from_secs(2), work)
        .await
        .expect("working in the session doesn't wait for the remote");
    let browse = ada.get("/api/w/docs/main");
    tokio::time::timeout(Duration::from_secs(8), browse)
        .await
        .expect("browsing shows what is here")
        .ok();
    let refused = tokio::time::timeout(Duration::from_secs(15), session.commit("Mine"))
        .await
        .expect("a commit gives up");
    assert!(refused.status.is_server_error());
    // The commit that didn't happen isn't in the history either.
    let log = ada.get("/api/w/docs/log").await.text();
    assert!(!log.contains("Mine"), "{log}");

    daemon.signal("-CONT");
    session.commit("Mine").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Mine\n");
}

/// Someone discards the session while a commit is on its way to a slow
/// remote: the commit still succeeds, and says so.
#[tokio::test]
async fn discarding_the_session_during_a_commit_waits_for_the_commit() {
    let port = support::free_port();
    let base = format!("git://127.0.0.1:{port}/");
    let app = App::start_with(&[("GIT_REMOTE_BASE", &base)]).await;
    let _daemon = Daemon::start(&app, port);
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    assert!(
        support::eventually(async || ada.get("/api/w/docs/main").await.status.is_success()).await
    );
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();

    let started = app.path().join("push-started");
    remote.hook(
        "pre-receive",
        &format!("#!/bin/sh\ntouch '{}'\nsleep 2\n", started.display()),
    );
    let discard = async {
        assert!(support::eventually(async || started.exists()).await);
        ada.delete(&session.path).await
    };
    let (committed, discarded) = tokio::join!(session.commit("Mine"), discard);
    assert!(committed.json()["commit"].is_string());
    assert!(discarded.status.is_success());
    assert_eq!(remote.read("main.typ").unwrap(), "= Mine\n");
}

/// The browser that asked to discard the session goes away before its turn
/// comes: everyone in the session is still told it is over.
#[tokio::test]
async fn an_abandoned_discard_still_ends_the_session_for_everyone() {
    let port = support::free_port();
    let base = format!("git://127.0.0.1:{port}/");
    let app = App::start_with(&[("GIT_REMOTE_BASE", &base)]).await;
    let _daemon = Daemon::start(&app, port);
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    assert!(
        support::eventually(async || ada.get("/api/w/docs/main").await.status.is_success()).await
    );
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    let mut live = session.live().await;
    live.open("main.typ").await;

    let started = app.path().join("push-started");
    remote.hook(
        "pre-receive",
        &format!("#!/bin/sh\ntouch '{}'\nsleep 2\n", started.display()),
    );
    let discard = async {
        assert!(support::eventually(async || started.exists()).await);
        let gave_up = std::time::Duration::from_millis(500);
        let answer = tokio::time::timeout(gave_up, ada.delete(&session.path)).await;
        assert!(answer.is_err(), "the discard didn't wait for the commit");
    };
    let (committed, ()) = tokio::join!(session.commit("Mine"), discard);
    assert!(committed.json()["commit"].is_string());
    assert!(live.ended().await, "still connected to a discarded session");
}
