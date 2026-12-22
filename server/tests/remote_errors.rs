//! The repository on the other end refuses a push or can't be reached.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};

use reqwest::StatusCode;
use serde_json::Value;
use support::{App, STAFF};

/// `git daemon` serving the app's remotes: unlike a remote that is a folder
/// on the same disk, it runs the repository's hooks on a push.
struct Daemon(Option<Child>);

impl Daemon {
    async fn start() -> (App, Self) {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let base = format!("git://127.0.0.1:{port}/");
        let app = App::start_with(&[("GIT_REMOTE_BASE", &base)]).await;
        let daemon = Command::new("git")
            .args(["daemon", "--reuseaddr", "--export-all"])
            .args(["--enable=receive-pack", "--listen=127.0.0.1"])
            .arg(format!("--port={port}"))
            .arg(format!(
                "--base-path={}",
                app.path().join("remotes").display()
            ))
            .process_group(0)
            .stderr(Stdio::null())
            .spawn()
            .expect("git daemon runs");
        let listening =
            support::eventually(async || std::net::TcpStream::connect(("127.0.0.1", port)).is_ok())
                .await;
        assert!(listening, "git daemon never listened");
        (app, Self(Some(daemon)))
    }

    /// Stops the daemon and the processes it started.
    fn stop(&mut self) {
        if let Some(mut daemon) = self.0.take() {
            let group = format!("-{}", daemon.id());
            let _ = Command::new("kill").args(["-KILL", "--", &group]).status();
            let _ = daemon.wait();
        }
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A push the repository refuses, as branch protection does, says so with the
/// repository's reason, and the work stays in the session to try again.
#[tokio::test]
async fn a_refused_push_says_why_and_keeps_the_work() {
    let (app, _daemon) = Daemon::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Ada's title\n").await.ok();

    let hook = app.path().join("remotes/bmt/docs/hooks/pre-receive");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\necho 'main is protected'\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

    let refused = session.commit("Mine").await.expect(StatusCode::BAD_GATEWAY);
    let refused: Value = serde_json::from_slice(&refused.body).unwrap();
    assert_eq!(refused["remote"], "refused");
    let reason = refused["reason"].as_str().unwrap();
    assert!(reason.contains("pre-receive hook declined"), "{reason}");
    assert!(reason.contains("main is protected"), "{reason}");
    assert!(refused["error"].as_str().unwrap().contains(reason));

    assert_eq!(remote.read("main.typ").unwrap(), "= Title\n");
    assert_eq!(
        support::names(&session.view().await["changes"]),
        ["main.typ"]
    );

    // Once the repository lets it through, the same commit goes in.
    std::fs::remove_file(&hook).unwrap();
    session.commit("Mine").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Ada's title\n");
}

/// A repository that can't be reached says so, without naming hosts or paths.
#[tokio::test]
async fn an_unreachable_repository_says_so_and_keeps_the_work() {
    let (app, mut daemon) = Daemon::start().await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Ada's title\n").await.ok();

    daemon.stop();
    let failed = session.commit("Mine").await.expect(StatusCode::BAD_GATEWAY);
    let failed: Value = serde_json::from_slice(&failed.body).unwrap();
    assert_eq!(failed["remote"], "unreachable");
    assert_eq!(failed["error"], "the repository couldn't be reached");
    assert_eq!(
        support::names(&session.view().await["changes"]),
        ["main.typ"]
    );
    assert_eq!(session.read("main.typ").await.text(), "= Ada's title\n");
}
