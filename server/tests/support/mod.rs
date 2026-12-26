//! Runs the real server binary against a real Postgres database, a git remote
//! on disk and a stand-in OIDC issuer, and drives it the way browsers do:
//! over HTTP with a session cookie, and over the session websocket with Yjs.

#![allow(dead_code)]

pub mod browser;
pub mod daemon;
pub mod idp;
pub mod live;
pub mod model;
pub mod remote;

use std::{
    path::Path,
    process::{Child, Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};

use reqwest::{
    Method, StatusCode,
    cookie::{CookieStore, Jar},
    header,
};
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use tempfile::TempDir;
use tokio::net::TcpSocket;

pub use idp::Idp;
pub use live::Live;
pub use remote::Remote;

pub const ADMINS: &str = "directors";
pub const STAFF: &str = "staff";
pub const WEBHOOK_SECRET: &str = "webhook-secret";
/// How long anything the server does in the background may take: autosave
/// waits 2 s after the last edit, and outside pushes are polled every second.
pub const SOON: Duration = Duration::from_secs(20);

pub struct App {
    pub url: String,
    pub idp: Idp,
    pub db: String,
    dir: TempDir,
    server: Option<Child>,
    port: Port,
    settings: Vec<(String, String)>,
}

impl App {
    pub async fn start() -> Self {
        Self::start_with(&[]).await
    }

    /// Starts the server with these settings on top of the usual ones.
    pub async fn start_with(settings: &[(&str, &str)]) -> Self {
        let mut app = Self::stopped(settings).await;
        app.launch().await;
        app
    }

    /// One whose server hasn't run yet, on an empty database.
    pub async fn stopped(settings: &[(&str, &str)]) -> Self {
        let admin_db = std::env::var("TEST_DATABASE_URL")
            .unwrap_or_else(|_| "postgres://typst:typst@localhost:5432/typst".into());
        let name = format!("test_{}", uuid::Uuid::new_v4().simple());
        let mut conn = PgConnection::connect(&admin_db)
            .await
            .expect("Postgres is not reachable; start it with `docker compose up -d postgres`");
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&mut conn)
            .await
            .unwrap();
        let db = format!("{}/{name}", admin_db.rsplit_once('/').unwrap().0);

        let dir = TempDir::new().unwrap();
        std::fs::create_dir_all(dir.path().join("remotes")).unwrap();
        let port = Port::reserve();
        Self {
            url: format!("http://127.0.0.1:{}", port.number()),
            idp: Idp::start().await,
            db,
            dir,
            server: None,
            port,
            settings: settings
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
        }
    }

    /// How much memory each Typst process that is still running holds, in MiB.
    pub fn typst_processes(&self) -> Vec<u64> {
        let server = self.server.as_ref().unwrap().id().to_string();
        let mut held = Vec::new();
        for entry in std::fs::read_dir("/proc").unwrap().flatten() {
            // One that ended meanwhile has no status.
            let Ok(status) = std::fs::read_to_string(entry.path().join("status")) else {
                continue;
            };
            let field = |name: &str| {
                let value = status.lines().find_map(|l| l.strip_prefix(name))?;
                Some(value.trim().trim_end_matches(" kB").to_owned())
            };
            if field("PPid:") == Some(server.clone())
                && let Some(kib) = field("VmRSS:")
            {
                held.push(kib.parse::<u64>().unwrap() / 1024);
            }
        }
        held
    }

    /// Starts the server and waits for it to give up.
    pub async fn fails_to_start(&mut self) {
        self.spawn_server();
        let gave_up = eventually(async || {
            let server = self.server.as_mut().unwrap();
            server.try_wait().unwrap().is_some_and(|s| !s.success())
        });
        assert!(gave_up.await, "the server kept running:\n{}", self.log());
        self.server = None;
    }

    fn spawn_server(&mut self) {
        let log = std::fs::File::create(self.dir.path().join("server.log")).unwrap();
        let server = Command::new(env!("CARGO_BIN_EXE_typst-editor"))
            .env_clear()
            .env("BIND", format!("127.0.0.1:{}", self.port.number()))
            .env("DATABASE_URL", &self.db)
            .env("PUBLIC_URL", &self.url)
            .env("OIDC_ISSUER", &self.idp.url)
            .env("OIDC_CLIENT_ID", idp::CLIENT_ID)
            .env("OIDC_CLIENT_SECRET", idp::CLIENT_SECRET)
            .env("SECRET_KEY", "dGVzdC1vbmx5LWtleS1kby1ub3QtdXNlLWluLXByb2Q=")
            .env("DATA_DIR", self.dir.path().join("data"))
            .env(
                "GIT_REMOTE_BASE",
                format!("{}/", self.dir.path().join("remotes").display()),
            )
            .env("ADMIN_GROUP", ADMINS)
            .env("STAFF_GROUP", STAFF)
            .env("GROUP_RECHECK_SECS", "1")
            .env("SYNC_INTERVAL_SECS", "1")
            .env("GITHUB_WEBHOOK_SECRET", WEBHOOK_SECRET)
            .envs(self.settings.iter().map(|(k, v)| (k, v)))
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .unwrap();
        self.server = Some(server);
    }

    /// Starts the server and waits for it to come up.
    pub async fn launch(&mut self) {
        self.spawn_server();
        let is_up = eventually(async || {
            self.log().contains("listening on")
                && reqwest::get(format!("{}/readyz", self.url))
                    .await
                    .is_ok_and(|r| r.status().is_success())
        })
        .await;
        assert!(is_up, "the server did not come up:\n{}", self.log());
    }

    /// Kills the server without warning, as a crash or a node drain would.
    pub fn crash(&mut self) {
        let mut server = self.server.take().expect("running");
        server.kill().unwrap();
        server.wait().unwrap();
    }

    pub async fn restart(&mut self) {
        if self.server.is_some() {
            self.crash();
        }
        self.launch().await;
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("server.log")).unwrap_or_default()
    }

    /// A git repository the server will reach as `owner/name`.
    pub fn remote(&self, repo: &str, files: &[(&str, &str)]) -> Remote {
        Remote::create(&self.dir.path().join("remotes").join(repo), files)
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Someone who has not signed in.
    pub fn anonymous(&self) -> Person {
        person(&self.url)
    }

    /// Signs `sub` in the way a browser does: to the issuer and back.
    pub async fn sign_in(&self, sub: &str) -> Person {
        let mut person = self.anonymous();
        person.id = sub.to_owned();
        let to_issuer = person.redirect(&format!("{}/auth/login", self.url)).await;
        assert!(to_issuer.starts_with(&self.idp.url), "{to_issuer}");
        // The stand-in issuer has no sign-in page; the person is named in the request.
        let back = person.redirect(&format!("{to_issuer}&as={sub}")).await;
        assert!(
            back.starts_with(&format!("{}/auth/callback", self.url)),
            "{back}"
        );
        let landed = person.redirect(&back).await;
        assert_eq!(landed, "/", "sign-in failed:\n{}", self.log());
        person
    }

    /// Adds a member of staff and signs them in.
    pub async fn staff(&self, sub: &str) -> Person {
        self.idp.person(sub, &[STAFF]);
        self.sign_in(sub).await
    }

    /// A workspace over a new remote `bmt/<name>` with `files`, made by a director.
    pub async fn workspace(&self, name: &str, files: &[(&str, &str)]) -> Remote {
        let repo = format!("bmt/{name}");
        let remote = self.remote(&repo, files);
        self.idp.person("setup-director", &[ADMINS]);
        let director = self.sign_in("setup-director").await;
        director
            .post("/api/workspaces", json!({ "repo": repo }))
            .await
            .expect(StatusCode::CREATED);
        remote
    }

    /// Stops the server from changing the rows of the sessions for now.
    pub async fn hold_sessions(&self) -> HeldSessions {
        let mut conn = PgConnection::connect(&self.db).await.unwrap();
        for query in ["BEGIN", "SELECT id FROM edit_sessions FOR UPDATE"] {
            sqlx::query(query).execute(&mut conn).await.unwrap();
        }
        HeldSessions(conn)
    }

    /// Makes Postgres refuse to log edits, until `accept_edits`.
    pub async fn refuse_edits(&self) {
        self.run_sql("ALTER TABLE document_updates RENAME TO away")
            .await;
    }

    pub async fn accept_edits(&self) {
        self.run_sql("ALTER TABLE away RENAME TO document_updates")
            .await;
    }

    async fn run_sql(&self, sql: &'static str) {
        let mut conn = PgConnection::connect(&self.db).await.unwrap();
        sqlx::query(sql).execute(&mut conn).await.unwrap();
    }

    /// Changes a person's role on a workspace directly, which has no API yet.
    pub async fn set_role(&self, workspace: &str, subject_type: &str, subject: &str, role: &str) {
        let mut conn = PgConnection::connect(&self.db).await.unwrap();
        sqlx::query(
            "INSERT INTO workspace_roles (workspace_id, subject_type, subject, role)
             SELECT id, $2, $3, $4 FROM workspaces WHERE name = $1",
        )
        .bind(workspace)
        .bind(subject_type)
        .bind(subject)
        .bind(role)
        .execute(&mut conn)
        .await
        .unwrap();
    }
}

/// Holds off whatever the server next writes about the sessions themselves,
/// until it is dropped.
pub struct HeldSessions(PgConnection);

impl Drop for App {
    fn drop(&mut self) {
        if let Some(mut server) = self.server.take() {
            let _ = server.kill();
            let _ = server.wait();
        }
        if std::thread::panicking() {
            eprintln!("--- server log ---\n{}", self.log());
        }
        // Dropping can't await, so the database is removed from a thread of its own.
        let (admin, name) = self.db.rsplit_once('/').unwrap();
        let (admin, name) = (format!("{admin}/postgres"), name.to_owned());
        let _ = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                if let Ok(mut conn) = PgConnection::connect(&admin).await {
                    let drop = format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)");
                    let _ = sqlx::query(sqlx::AssertSqlSafe(drop))
                        .execute(&mut conn)
                        .await;
                }
            });
        })
        .join();
    }
}

/// A port that no other test gets while this is held. Its socket never
/// listens, so a server that sets `SO_REUSEADDR` can still listen there.
pub struct Port(TcpSocket);

impl Port {
    pub fn reserve() -> Self {
        let socket = TcpSocket::new_v4().unwrap();
        socket.set_reuseaddr(true).unwrap();
        socket.bind(([127, 0, 0, 1], 0).into()).unwrap();
        Self(socket)
    }

    pub fn number(&self) -> u16 {
        self.0.local_addr().unwrap().port()
    }
}

fn person(app_url: &str) -> Person {
    let jar = Arc::new(Jar::default());
    Person {
        id: String::new(),
        app_url: app_url.to_owned(),
        http: reqwest::Client::builder()
            .cookie_provider(jar.clone())
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap(),
        jar,
    }
}

/// One browser: a cookie jar and the requests the web app makes.
pub struct Person {
    /// Who they are to the issuer; empty if nobody is signed in.
    pub id: String,
    app_url: String,
    http: reqwest::Client,
    jar: Arc<Jar>,
}

pub struct Answer {
    pub status: StatusCode,
    pub headers: header::HeaderMap,
    pub body: Vec<u8>,
    request: String,
}

impl Answer {
    #[track_caller]
    pub fn expect(self, status: StatusCode) -> Self {
        assert_eq!(
            self.status,
            status,
            "{}: {}",
            self.request,
            String::from_utf8_lossy(&self.body)
        );
        self
    }

    #[track_caller]
    pub fn ok(self) -> Self {
        assert!(
            self.status.is_success(),
            "{} answered {}: {}",
            self.request,
            self.status,
            String::from_utf8_lossy(&self.body)
        );
        self
    }

    /// The JSON that comes with a refusal.
    #[track_caller]
    pub fn refused(self, status: StatusCode) -> Value {
        serde_json::from_slice(&self.expect(status).body).expect("a JSON answer")
    }

    #[track_caller]
    pub fn json(self) -> Value {
        let answer = self.ok();
        serde_json::from_slice(&answer.body).expect("a JSON answer")
    }

    #[track_caller]
    pub fn text(self) -> String {
        String::from_utf8(self.ok().body).expect("a text answer")
    }
}

impl Person {
    pub async fn redirect(&self, url: &str) -> String {
        let response = self.http.get(url).send().await.unwrap();
        assert!(
            response.status().is_redirection(),
            "{url}: {}",
            response.status()
        );
        response.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .to_owned()
    }

    pub async fn send(&self, method: Method, path: &str, body: Option<Body>) -> Answer {
        let request = self
            .http
            .request(method.clone(), format!("{}{path}", self.app_url));
        let request = match body {
            Some(Body::Json(json)) => request.json(&json),
            Some(Body::Bytes(bytes)) => request.body(bytes),
            None => request,
        };
        let response = request.send().await.unwrap();
        Answer {
            status: response.status(),
            headers: response.headers().clone(),
            body: response.bytes().await.unwrap().to_vec(),
            request: format!("{method} {path}"),
        }
    }

    pub async fn get(&self, path: &str) -> Answer {
        self.send(Method::GET, path, None).await
    }

    pub async fn post(&self, path: &str, body: Value) -> Answer {
        self.send(Method::POST, path, Some(Body::Json(body))).await
    }

    pub async fn put(&self, path: &str, body: impl Into<Vec<u8>>) -> Answer {
        self.send(Method::PUT, path, Some(Body::Bytes(body.into())))
            .await
    }

    pub async fn delete(&self, path: &str) -> Answer {
        self.send(Method::DELETE, path, None).await
    }

    pub async fn start_session(&self, slug: &str) -> Session<'_> {
        let created = self
            .post(&format!("/api/w/{slug}/sessions"), json!({}))
            .await
            .json();
        self.session(slug, created["id"].as_str().expect("the session's id"))
    }

    /// Where the default branch is read without a session: the address of its latest commit.
    pub async fn browse(&self, slug: &str) -> String {
        let main = self.get(&format!("/api/w/{slug}/main")).await.json();
        let commit = main["commit"].as_str().unwrap();
        format!("/api/w/{slug}/history/{commit}")
    }

    /// The entries of one kind (`commit` or `saved`) in the workspace's history, newest first.
    pub async fn log(&self, slug: &str, kind: &str, query: &str) -> Vec<Value> {
        let page = self.get(&format!("/api/w/{slug}/log?{query}")).await.json();
        let entries = page["entries"].as_array().unwrap().iter();
        entries.filter(|e| e["kind"] == kind).cloned().collect()
    }

    /// The file that was kept as the saved version `id`.
    pub async fn saved(&self, slug: &str, id: &Value) -> String {
        let id = id.as_str().unwrap();
        let entry = self.get(&format!("/api/w/{slug}/log/{id}")).await.json();
        assert_eq!(entry["files"].as_array().unwrap().len(), 1, "{entry}");
        self.saved_file(slug, id, entry["files"][0]["path"].as_str().unwrap())
            .await
    }

    pub async fn saved_file(&self, slug: &str, id: &str, path: &str) -> String {
        let url = format!("/api/w/{slug}/history/{id}/files/{path}");
        self.get(&url).await.text()
    }

    /// A session someone else started.
    pub fn session(&self, slug: &str, id: &str) -> Session<'_> {
        Session {
            person: self,
            id: id.to_owned(),
            path: format!("/api/w/{slug}/sessions/{id}"),
        }
    }

    /// The `Cookie` header a browser would send to the app.
    pub fn cookies(&self) -> String {
        let url = self.app_url.parse().unwrap();
        self.jar
            .cookies(&url)
            .map(|v| v.to_str().unwrap().to_owned())
            .unwrap_or_default()
    }

    pub fn app_url(&self) -> &str {
        &self.app_url
    }
}

pub enum Body {
    Json(Value),
    Bytes(Vec<u8>),
}

/// An edit session as one person sees it.
pub struct Session<'a> {
    pub person: &'a Person,
    pub id: String,
    pub path: String,
}

impl Session<'_> {
    /// Asks for something under the session's address, such as `saved`.
    pub async fn get(&self, what: &str) -> Answer {
        self.person.get(&format!("{}/{what}", self.path)).await
    }

    pub async fn post(&self, what: &str, body: Value) -> Answer {
        let path = format!("{}/{what}", self.path);
        self.person.post(&path, body).await
    }

    /// The commit with the files as they are now, all that was typed included.
    pub async fn open_commit(&self) -> Value {
        self.get("open-commit").await.json()["id"].clone()
    }

    pub async fn view(&self) -> Value {
        self.person.get(&self.path).await.json()
    }

    pub async fn read(&self, file: &str) -> Answer {
        self.get(&format!("files/{file}")).await
    }

    pub async fn write(&self, file: &str, content: impl Into<Vec<u8>>) -> Answer {
        let path = format!("{}/files/{file}", self.path);
        self.person.put(&path, content).await
    }

    pub async fn remove(&self, file: &str) -> Answer {
        let path = format!("{}/files/{file}", self.path);
        self.person.delete(&path).await
    }

    pub async fn rename(&self, from: &str, to: &str) -> Answer {
        self.post("rename", json!({ "from": from, "to": to })).await
    }

    pub async fn commit(&self, message: &str) -> Answer {
        self.post("commit", json!({ "message": message })).await
    }

    /// Commits these files and leaves the others changed.
    pub async fn commit_only(&self, message: &str, paths: &[&str]) -> Answer {
        let body = json!({ "message": message, "files": self.ids(paths).await });
        self.post("commit", body).await
    }

    /// The ids of these files, also of deleted ones that aren't committed.
    pub async fn ids(&self, paths: &[&str]) -> Value {
        let view = self.view().await;
        let all = ["files", "changes"].map(|list| view[list].as_array().unwrap().iter());
        let all: Vec<_> = all.into_iter().flatten().collect();
        let id_of =
            |path: &&str| all.iter().find(|file| file["path"] == **path).unwrap()["id"].clone();
        paths.iter().map(id_of).collect()
    }

    /// Puts main's side of every conflict into the files.
    pub async fn rebase(&self) -> Answer {
        self.post("rebase", json!({})).await
    }

    /// Ends the conflict in `file` with it as it is, or with the version it clashes with.
    pub async fn settle(&self, file: &str, keep: &str) -> Answer {
        let body = json!({ "path": file, "keep": keep });
        self.post("settle", body).await
    }

    /// Rebases, and settles `file` with `mine` as it was before or with `theirs`.
    /// Gives the answer that says what was saved. Main's folder can only be taken.
    pub async fn resolve(&self, file: &str, keep: &str) -> Answer {
        let view = self.view().await;
        let mut conflicts = view["conflicts"].as_array().unwrap().iter();
        let shown = conflicts.find(|c| c["path"] == file);
        if shown.is_some_and(|c| c["theirs"]["kind"] == "folder") {
            return self.settle(file, keep).await;
        }
        let mine = self.read(file).await;
        let rebased = self.rebase().await.ok();
        if keep == "theirs" {
            return self.settle(file, "theirs").await;
        }
        let now = self.read(file).await;
        if mine.status.is_success() && now.body != mine.body {
            self.write(file, mine.body.to_vec()).await.ok();
        }
        self.settle(file, "current").await.ok();
        rebased
    }

    /// The names of the files changed since the last commit.
    pub async fn changes(&self) -> Vec<String> {
        names(&self.view().await["changes"])
    }

    /// The names of the files that conflict with main and aren't rebased yet.
    pub async fn conflicts(&self) -> Vec<String> {
        names(&self.view().await["conflicts"])
    }

    /// The names of the files whose conflicts are in their text, waiting to be settled.
    pub async fn unsettled(&self) -> Vec<String> {
        names(&self.view().await["unsettled"])
    }

    /// Waits for the session to show a conflict on `path`.
    pub async fn conflict(&self, path: &str) -> Value {
        let shown = soon(async || {
            let view = self.view().await;
            let mut conflicts = view["conflicts"].as_array().unwrap().iter();
            conflicts.find(|c| c["path"] == path).cloned()
        });
        let shown = shown.await;
        shown.unwrap_or_else(|| panic!("{path} never showed up as a conflict"))
    }

    /// Waits until the session has taken in the commit `main`, and gives how it looks then.
    #[track_caller]
    pub fn follows(&self, main: impl ToString) -> impl Future<Output = Value> {
        let caller = std::panic::Location::caller();
        let main = main.to_string();
        async move {
            let followed = soon(async || {
                let view = self.view().await;
                (view["main_commit"] == main).then_some(view)
            });
            let followed = followed.await;
            followed
                .unwrap_or_else(|| panic!("{caller}: the session never followed main to {main}"))
        }
    }

    /// The names of the session's files.
    pub async fn files(&self) -> Vec<String> {
        names(&self.view().await["files"])
    }

    /// Opens the session's websocket, as the editor page does.
    pub async fn live(&self) -> Live {
        Live::connect(self.person, &self.path)
            .await
            .expect("the websocket opens")
    }

    /// Waits until the session's saved copy of `file` is `text`.
    #[track_caller]
    pub fn saved<'a>(&'a self, file: &'a str, text: &'a str) -> impl Future<Output = ()> + 'a {
        let caller = std::panic::Location::caller();
        async move {
            let mut last = String::new();
            let reached = eventually(async || {
                let answer = self.read(file).await;
                last = String::from_utf8_lossy(&answer.body).into_owned();
                answer.status.is_success() && last == text
            })
            .await;
            assert!(
                reached,
                "{caller}: {file} was never saved as {text:?}; it is {last:?}"
            );
        }
    }
}

pub fn names(entries: &Value) -> Vec<String> {
    entries
        .as_array()
        .expect("a list")
        .iter()
        .map(|e| e["path"].as_str().expect("a path").to_owned())
        .collect()
}

/// The same files without the ids they have.
pub fn without_ids(files: &Value) -> Value {
    let mut files = files.clone();
    for file in files.as_array_mut().expect("a list") {
        let id = file.as_object_mut().expect("a file").remove("id");
        assert!(id.is_some_and(|id| id.is_string()));
    }
    files
}

/// Polls `find` until it gives something or `SOON` passes.
pub async fn soon<T>(mut find: impl AsyncFnMut() -> Option<T>) -> Option<T> {
    let started = Instant::now();
    loop {
        let found = find().await;
        if found.is_some() || started.elapsed() > SOON {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Polls `check` until it holds or `SOON` passes.
pub async fn eventually(mut check: impl AsyncFnMut() -> bool) -> bool {
    soon(async || check().await.then_some(())).await.is_some()
}
