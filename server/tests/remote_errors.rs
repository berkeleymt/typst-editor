//! The repository on the other end refuses a push or can't be reached.

mod support;

use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::process::Command;

use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{ADMINS, Remote, daemon::Daemon};

/// A push the repository refuses, as branch protection does, says so with the
/// repository's reason, and the work stays in the session to try again.
#[tokio::test]
async fn a_refused_push_says_why_and_keeps_the_work() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Ada's title\n").await.ok();

    remote.hook(
        "pre-receive",
        "#!/bin/sh\necho 'main is protected'\nexit 1\n",
    );

    let refused = session
        .commit("Mine")
        .await
        .refused(StatusCode::BAD_GATEWAY);
    assert_eq!(refused["remote"], "refused");
    let reason = refused["reason"].as_str().unwrap();
    assert!(reason.contains("pre-receive hook declined"), "{reason}");
    assert!(reason.contains("main is protected"), "{reason}");
    assert!(refused["error"].as_str().unwrap().contains(reason));

    assert_eq!(remote.read("main.typ").unwrap(), "= Title\n");
    assert_eq!(session.changes().await, ["main.typ"]);

    // Once the repository lets it through, the same commit goes in.
    remote.hook("pre-receive", "#!/bin/sh\n");
    session.commit("Mine").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Ada's title\n");
}

/// A repository that can't be reached says so, without naming hosts or paths.
#[tokio::test]
async fn an_unreachable_repository_says_so_and_keeps_the_work() {
    let (app, daemon) = Daemon::start(&[]).await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Ada's title\n").await.ok();

    drop(daemon);
    let failed = session
        .commit("Mine")
        .await
        .refused(StatusCode::BAD_GATEWAY);
    assert_eq!(failed["remote"], "unreachable");
    assert_eq!(failed["error"], "the repository couldn't be reached");
    assert_eq!(session.changes().await, ["main.typ"]);
    assert_eq!(session.read("main.typ").await.text(), "= Ada's title\n");
}

/// A deleted main stays deleted: a commit says so and keeps the work, and what
/// was fetched before can still be read. It goes in once main is back.
#[tokio::test]
async fn a_deleted_main_is_not_brought_back_by_a_commit() {
    let (app, _daemon) = Daemon::start(&[]).await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Ada's title\n").await.ok();

    let head = remote.head();
    remote.branch("old", head);
    remote.delete_branch("main");
    for _ in 0..2 {
        let failed = session
            .commit("Mine")
            .await
            .refused(StatusCode::BAD_GATEWAY);
        assert_eq!(failed["error"], "the repository has no branch called main");
        assert!(!remote.has_branch("main"));
    }
    assert_eq!(session.changes().await, ["main.typ"]);
    assert_eq!(session.read("main.typ").await.text(), "= Ada's title\n");

    remote.branch("main", head);
    session.commit("Mine").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Ada's title\n");
}

#[tokio::test]
async fn a_workspace_needs_a_repository_with_its_branch() {
    let (app, _daemon) = Daemon::start(&[]).await;
    app.remote("bmt/docs", &[("main.typ", "= Docs\n")]);
    // A branch listed before main, named in Latin-1.
    let name = OsStr::from_bytes(b"archive-\xe9");
    let branched = Command::new("git")
        .arg("-C")
        .arg(app.path().join("remotes/bmt/docs"))
        .args(["branch".as_ref(), name, "main".as_ref()])
        .status();
    assert!(branched.unwrap().success());
    Remote::create_empty(&app.path().join("remotes/bmt/empty"));
    app.idp.person("grace", &[ADMINS]);
    let grace = app.sign_in("grace").await;
    let create = async |repo: &str, branch: Option<&str>| {
        let body = json!({ "repo": repo, "default_branch": branch });
        grace.post("/api/workspaces", body).await
    };

    for (repo, branch, says) in [
        ("bmt/dcos", None, "the repository"),
        ("bmt/empty", None, "the repository is empty"),
        ("bmt/docs", Some("master"), "no branch called master"),
    ] {
        let refused = create(repo, branch).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{repo}");
        let error: Value = serde_json::from_slice(&refused.body).unwrap();
        assert!(error["error"].as_str().unwrap().contains(says), "{error}");
    }
    // The name is still free for the right repository.
    create("bmt/docs", None).await.expect(StatusCode::CREATED);
}
