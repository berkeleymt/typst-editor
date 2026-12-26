//! `git daemon` serving the test's remotes. Unlike a remote that is a folder on
//! the same disk, it runs the repository's hooks on a push, and it can go
//! silent or away.

use std::{
    net::TcpStream,
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
};

use super::{App, Port, eventually};

pub struct Daemon {
    process: Child,
    _port: Port,
}

impl Daemon {
    /// Starts the daemon, and an app with these settings that reaches its remotes through it.
    pub async fn start(settings: &[(&str, &str)]) -> (App, Self) {
        let reserved = Port::reserve();
        let port = reserved.number();
        let base = format!("git://127.0.0.1:{port}/");
        let settings = [&[("GIT_REMOTE_BASE", base.as_str())], settings].concat();
        let app = App::start_with(&settings).await;
        let remotes = app.path().join("remotes");
        let daemon = Command::new("git")
            .args(["daemon", "--reuseaddr", "--export-all"])
            .args(["--enable=receive-pack", "--listen=127.0.0.1"])
            .arg(format!("--port={port}"))
            .arg(format!("--base-path={}", remotes.display()))
            // Its own process group, so signals reach the children it starts.
            .process_group(0)
            .stderr(Stdio::null())
            .spawn()
            .expect("git daemon runs");
        let daemon = Self {
            process: daemon,
            _port: reserved,
        };
        let listening = eventually(async || TcpStream::connect(("127.0.0.1", port)).is_ok()).await;
        assert!(listening, "git daemon never listened");
        (app, daemon)
    }

    /// Goes silent without closing its connections.
    pub fn pause(&self) {
        self.signal("-STOP");
    }

    pub fn resume(&self) {
        self.signal("-CONT");
    }

    fn signal(&self, signal: &str) {
        let group = format!("-{}", self.process.id());
        let sent = Command::new("kill").args([signal, "--", &group]).status();
        assert!(sent.unwrap().success());
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.signal("-KILL");
        let _ = self.process.wait();
    }
}
