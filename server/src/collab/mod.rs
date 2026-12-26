//! Live editing. Each collaboration session has one task that owns its Yjs
//! documents: it stores each edit in Postgres, applies and relays it, and
//! autosaves changed files to the session's open commit. Postgres has everything
//! that was applied, so when something fails, the browsers concerned are cut off
//! and catch up as they connect again.

pub mod text;
mod wire;

use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use futures_util::future::BoxFuture;
use serde::Serialize;
use sqlx::PgPool;
use text::{Edit, TEXT, unix_lines, whole};
use tokio::{
    sync::{mpsc, oneshot},
    time::Instant,
};
use uuid::Uuid;
use wire::FromBrowser;
use yrs::{
    Doc, ReadTxn, StateVector, Text, Transact,
    updates::{decoder::Decode, encoder::Encode},
};

use crate::{
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Author, Change},
    },
    open_commit::{self, Followed, Replaced},
};

/// Autosave this long after the last edit…
const AUTOSAVE_QUIET: Duration = Duration::from_secs(2);
/// …but at least this often while edits keep coming.
const AUTOSAVE_MAX: Duration = Duration::from_secs(10);

pub type ConnId = u64;

/// What the session task needs to know about its session.
#[derive(Clone)]
pub struct SessionCtx {
    pub id: Uuid,
    pub repo: RepoHandle,
}

/// A message for one browser.
pub enum Out {
    Binary(Vec<u8>),
    Text(Cow<'static, str>),
}

/// The file tree may have changed; reload it.
const TREE_CHANGED: &str = r#"{"type":"tree"}"#;

enum Cmd {
    Join {
        conn: ConnId,
        user: User,
        can_edit: bool,
        out: mpsc::Sender<Out>,
    },
    Leave {
        conn: ConnId,
    },
    Frame {
        conn: ConnId,
        bytes: Vec<u8>,
    },
    /// A browser shows this file now, or none.
    Looking {
        conn: ConnId,
        path: Option<String>,
    },
    /// Edits that came in a request instead, as their page was going away.
    Edits {
        user: User,
        bytes: Vec<u8>,
        done: oneshot::Sender<Result<()>>,
    },
    Flush {
        done: oneshot::Sender<Result<()>>,
    },
    Exclusive {
        job: Job,
    },
    /// Tell every browser in the session something (JSON text).
    Notify {
        text: String,
    },
}

/// Runs once the session's live edits are in git (or with why they aren't),
/// and says how git changed underneath the live documents. What it gives
/// besides is called once they match.
type Job = Box<dyn FnOnce(Result<()>) -> BoxFuture<'static, (Option<Replaced>, Answer)> + Send>;
type Answer = Box<dyn FnOnce() + Send>;

pub struct Collab {
    db: PgPool,
    sessions: Mutex<HashMap<Uuid, mpsc::Sender<Cmd>>>,
    next_conn: AtomicU64,
}

/// One browser's place in a session; dropping it leaves.
pub struct Connection {
    conn: ConnId,
    session: mpsc::Sender<Cmd>,
    pub out: mpsc::Receiver<Out>,
}

impl Connection {
    pub fn sender(&self) -> FrameSender {
        FrameSender {
            conn: self.conn,
            session: self.session.clone(),
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.session.try_send(Cmd::Leave { conn: self.conn });
    }
}

pub struct FrameSender {
    conn: ConnId,
    session: mpsc::Sender<Cmd>,
}

impl FrameSender {
    pub async fn send(&self, bytes: Vec<u8>) {
        let _ = self
            .session
            .send(Cmd::Frame {
                conn: self.conn,
                bytes,
            })
            .await;
    }

    /// Says which file the browser shows, for the others to see.
    pub async fn looking(&self, path: Option<String>) {
        let conn = self.conn;
        let _ = self.session.send(Cmd::Looking { conn, path }).await;
    }
}

impl Collab {
    pub fn new(db: PgPool) -> Arc<Self> {
        Arc::new(Self {
            db,
            sessions: Mutex::default(),
            next_conn: AtomicU64::new(1),
        })
    }

    fn session(&self, ctx: &SessionCtx) -> mpsc::Sender<Cmd> {
        self.sessions
            .lock()
            .unwrap()
            .entry(ctx.id)
            .or_insert_with(|| {
                let (tx, rx) = mpsc::channel(256);
                tokio::spawn(Session::new(ctx.clone(), self.db.clone()).run(rx));
                tx
            })
            .clone()
    }

    pub async fn join(&self, ctx: &SessionCtx, user: User, can_edit: bool) -> Result<Connection> {
        let conn = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let (out_tx, out) = mpsc::channel(256);
        let session = self.session(ctx);
        session
            .send(Cmd::Join {
                conn,
                user,
                can_edit,
                out: out_tx,
            })
            .await
            .ok()
            .context("the session task stopped")?;
        Ok(Connection { conn, session, out })
    }

    /// Sends the session task a command, and waits for what it answers on `done`.
    async fn ask<T, E: From<anyhow::Error>>(
        &self,
        ctx: &SessionCtx,
        cmd: impl FnOnce(oneshot::Sender<Result<T, E>>) -> Cmd,
    ) -> Result<T, E> {
        let (done, result) = oneshot::channel();
        let sent = self.session(ctx).send(cmd(done)).await;
        sent.ok().context("the session task stopped")?;
        result.await.context("the session task stopped")?
    }

    /// Stores and applies what a browser couldn't be sure had arrived.
    pub async fn edits(&self, ctx: &SessionCtx, user: User, bytes: Vec<u8>) -> Result<()> {
        self.ask(ctx, |done| Cmd::Edits { user, bytes, done }).await
    }

    /// Writes every live edit to the session's open commit now.
    pub async fn flush(&self, ctx: &SessionCtx) -> Result<()> {
        self.ask(ctx, |done| Cmd::Flush { done }).await
    }

    /// Runs `f` on the session's open commit with nothing else touching it: live
    /// edits are written to git first, and no edit is applied until `f` is
    /// done and the live documents match what it left in git. `f` answers with
    /// what it replaced the open commit with, if it did.
    pub async fn exclusive<T, E, Fut>(
        &self,
        ctx: &SessionCtx,
        f: impl FnOnce() -> Fut + Send + 'static,
    ) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<anyhow::Error> + Send + 'static,
        Fut: Future<Output = Result<(T, Option<Replaced>), E>> + Send + 'static,
    {
        self.ask(ctx, |done| {
            let job: Job = Box::new(move |flushed| {
                Box::pin(async move {
                    let made = match flushed {
                        Ok(()) => f().await,
                        Err(e) => Err(e.into()),
                    };
                    let (value, reset) = match made {
                        Ok((value, reset)) => (Ok(value), reset),
                        // What failed replaced nothing.
                        Err(e) => (Err(e), None),
                    };
                    let answer: Answer = Box::new(move || {
                        let _ = done.send(value);
                    });
                    (reset, answer)
                })
            });
            Cmd::Exclusive { job }
        })
        .await
    }

    /// Tells every browser connected to the session something, as JSON text.
    pub async fn notify(&self, session_id: Uuid, text: String) {
        let session = self.sessions.lock().unwrap().get(&session_id).cloned();
        if let Some(session) = session {
            let _ = session.send(Cmd::Notify { text }).await;
        }
    }
}

struct Conn {
    user: User,
    can_edit: bool,
    out: mpsc::Sender<Out>,
    /// Per document: the awareness clients this browser announced, with their
    /// latest clocks, and its latest announcement to replay to newcomers.
    awareness: HashMap<Uuid, (HashMap<u64, u64>, Vec<u8>)>,
    /// The file it shows. Not simply what it subscribes to: browsers also
    /// follow files they showed before.
    looking_at: Option<String>,
}

/// Someone in the session, as the others see them.
#[derive(Serialize)]
struct Present<'a> {
    id: &'a str,
    name: &'a str,
    avatar_url: Option<&'a str>,
    /// The files they have open, one per browser at most.
    paths: BTreeSet<&'a str>,
}

/// The edits to a document that the last autosave to git doesn't have.
struct Unsaved {
    since: Instant,
    /// Who made them, first editor first. Nobody, for edits recovered after a
    /// restart: who made those isn't known any more.
    editors: Vec<User>,
}

struct LiveDoc {
    doc: Doc,
    subscribers: HashSet<ConnId>,
    /// None if the last autosave to git has everything in it.
    unsaved: Option<Unsaved>,
    /// The awareness clients each person last used, by user id. Kept after
    /// they disconnect, since they come back with the same one.
    cursors: HashMap<String, VecDeque<u64>>,
}

/// How many of someone's awareness clients to remember per document.
const CURSORS_KEPT: usize = 32;

impl LiveDoc {
    fn new(doc: Doc) -> Self {
        Self {
            doc,
            subscribers: HashSet::new(),
            unsaved: None,
            cursors: HashMap::new(),
        }
    }

    /// Whether `client` is this person's to use, which it is from then on
    /// unless someone else had it first. Ids still `in_use` are never
    /// forgotten to make room, so nobody can push out a cursor that is shown.
    fn claim_cursor(&mut self, user_id: &str, client: u64, in_use: &HashSet<u64>) -> bool {
        let taken = |(owner, clients): (&String, &VecDeque<u64>)| {
            owner != user_id && clients.contains(&client)
        };
        if self.cursors.iter().any(taken) {
            return false;
        }
        let mine = self.cursors.entry(user_id.to_owned()).or_default();
        if mine.contains(&client) {
            return true;
        }
        if mine.len() >= CURSORS_KEPT {
            let Some(old) = mine.iter().position(|id| !in_use.contains(id)) else {
                return false;
            };
            mine.remove(old);
        }
        mine.push_back(client);
        true
    }

    fn text(&self) -> String {
        text::content(&self.doc)
    }

    fn is_saved(&self) -> bool {
        self.unsaved.is_none()
    }

    fn edited(&mut self, by: Option<User>) {
        let unsaved = self.unsaved.get_or_insert_with(|| Unsaved {
            since: Instant::now(),
            editors: Vec::new(),
        });
        if let Some(by) = by
            && !unsaved.editors.iter().any(|user| user.id == by.id)
        {
            unsaved.editors.push(by);
        }
    }
}

struct Session {
    ctx: SessionCtx,
    db: PgPool,
    conns: HashMap<ConnId, Conn>,
    docs: HashMap<Uuid, LiveDoc>,
    /// When the pending autosave is due, and when its first edit arrived.
    autosave: Option<(Instant, Instant)>,
    /// Someone came, left or opened another file, and the browsers don't know yet.
    people_changed: bool,
    /// Edits from before a restart may still have to be loaded from Postgres.
    recovering: bool,
}

impl Session {
    fn new(ctx: SessionCtx, db: PgPool) -> Self {
        Self {
            ctx,
            db,
            conns: HashMap::new(),
            docs: HashMap::new(),
            autosave: None,
            people_changed: false,
            recovering: true,
        }
    }

    async fn run(mut self, mut inbox: mpsc::Receiver<Cmd>) {
        self.autosave_now("recovering live edits").await;
        loop {
            let due = self.autosave.map(|(due, _)| due);
            // With none to come, this waits for ever.
            let autosave_due = async {
                match due {
                    Some(due) => tokio::time::sleep_until(due).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                cmd = inbox.recv() => match cmd {
                    // Dropping `self` drops every browser's channel, which ends its socket.
                    None => break,
                    Some(cmd) => self.handle(cmd).await,
                },
                () = autosave_due => self.autosave_now("autosave").await,
            }
            // Again if telling them cut someone off.
            while std::mem::take(&mut self.people_changed) {
                self.broadcast_all(self.people());
            }
        }
    }

    async fn autosave_now(&mut self, doing: &str) {
        if let Err(e) = self.flush().await {
            tracing::error!(session = %self.ctx.id, "{doing}: {e:#}");
            // The edits are still in Postgres; try again shortly.
            let now = Instant::now();
            self.autosave = Some((now + AUTOSAVE_MAX, now));
        }
    }

    /// After a restart: loads edits stored in Postgres but never autosaved to git.
    async fn recover(&mut self) -> Result<()> {
        for id in db::documents_with_updates(&self.db, self.ctx.id).await? {
            if let Some(doc) = self.load(id).await? {
                doc.edited(None);
            }
        }
        self.recovering = false;
        Ok(())
    }

    /// Forgets the documents in memory, which may not be what Postgres has. Every
    /// browser is cut off, and gets what is there as it connects again.
    fn start_over(&mut self) {
        self.docs.clear();
        for conn in self.conns.keys().copied().collect::<Vec<_>>() {
            self.leave(conn);
        }
        self.recovering = true;
        let now = Instant::now();
        self.autosave = Some((now + AUTOSAVE_QUIET, now));
    }

    async fn handle(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Join {
                conn,
                user,
                can_edit,
                out,
            } => {
                self.conns.insert(
                    conn,
                    Conn {
                        user,
                        can_edit,
                        out,
                        awareness: HashMap::new(),
                        looking_at: None,
                    },
                );
                self.tell_if_saved(conn);
                self.people_changed = true;
            }
            Cmd::Leave { conn } => self.leave(conn),
            Cmd::Frame { conn, bytes } => {
                if let Err(e) = self.frame(conn, &bytes).await {
                    tracing::warn!(session = %self.ctx.id, "cutting a browser off: {e:#}");
                    self.leave(conn);
                }
            }
            Cmd::Looking { conn, path } => {
                if let Some(c) = self.conns.get_mut(&conn)
                    && c.looking_at != path
                {
                    c.looking_at = path;
                    self.people_changed = true;
                }
            }
            Cmd::Edits { user, bytes, done } => {
                let _ = done.send(self.edits(&user, &bytes).await);
            }
            Cmd::Flush { done } => {
                let _ = done.send(self.flush().await);
            }
            Cmd::Notify { text } => self.broadcast_all(text),
            Cmd::Exclusive { job } => {
                let flushed = self.flush().await;
                let before = db::open_commit(&self.db, self.ctx.id).await;
                let (replaced, answer) = job(flushed).await;
                match replaced {
                    Some(replaced) => {
                        self.follow(replaced.documents, replaced.moved).await;
                        self.broadcast_all(TREE_CHANGED);
                    }
                    // A job that failed may have changed the files before that.
                    None => {
                        let now = db::open_commit(&self.db, self.ctx.id).await;
                        if !matches!((before, now), (Ok(before), Ok(now)) if before == now) {
                            self.start_over();
                        }
                    }
                }
                answer();
            }
        }
    }

    /// Everyone here and the files they have open, as the message that says so.
    fn people(&self) -> String {
        let mut people = BTreeMap::new();
        for conn in self.conns.values() {
            let user = &conn.user;
            people
                .entry(&user.id)
                .or_insert_with(|| Present {
                    id: &user.id,
                    name: &user.name,
                    avatar_url: user.avatar_url.as_deref(),
                    paths: BTreeSet::new(),
                })
                .paths
                .extend(conn.looking_at.as_deref());
        }
        let people: Vec<_> = people.into_values().collect();
        serde_json::json!({ "type": "people", "people": people }).to_string()
    }

    fn leave(&mut self, conn: ConnId) {
        let Some(gone) = self.conns.remove(&conn) else {
            return;
        };
        self.people_changed = true;
        for (id, (clients, _)) in gone.awareness {
            self.announce_gone(id, conn, clients);
        }
        for doc in self.docs.values_mut() {
            doc.subscribers.remove(&conn);
        }
        // Nobody is here and everything is in git: free the documents.
        if self.conns.is_empty() && self.autosave.is_none() {
            self.docs.clear();
        }
    }

    async fn frame(&mut self, conn: ConnId, bytes: &[u8]) -> Result<()> {
        match wire::decode(bytes)? {
            FromBrowser::Connect(versions) => self.connect(conn, versions).await,
            FromBrowser::Open(path) => self.open(conn, path).await,
            FromBrowser::Edit { id, count, update } => {
                let Some(editor) = self.editor(conn, id) else {
                    return Ok(());
                };
                self.edit(Some(conn), editor, id, update).await?;
                self.send(conn, wire::stored(id, count));
                Ok(())
            }
            FromBrowser::Cursor { id, update } => self.show_cursor(conn, id, update),
            FromBrowser::Leave(id) => {
                self.let_go(conn, id);
                Ok(())
            }
        }
    }

    /// Makes both sides equal: the browser gets what it lacks of the documents it
    /// has open, and what it needs to send the reverse.
    async fn connect(&mut self, conn: ConnId, versions: Vec<(Uuid, &[u8])>) -> Result<()> {
        let db = self.db.clone();
        let versions: HashMap<Uuid, &[u8]> = versions.into_iter().collect();
        let mut documents = Vec::new();
        // Going by what is here: a browser can name any number of others.
        for id in db::documents(&db, self.ctx.id).await? {
            let Some(theirs) = versions.get(&id) else {
                continue;
            };
            let Some(doc) = self.load(id).await? else {
                continue;
            };
            let theirs = StateVector::decode_v1(theirs)?;
            doc.subscribers.insert(conn);
            let txn = doc.doc.transact();
            let ours = txn.state_vector().encode_v1();
            documents.push((id, ours, txn.encode_diff_v1(&theirs)));
        }
        let files = self.files(BTreeMap::new()).await?;
        self.send(conn, wire::connected(&files, &documents));
        for (id, _, _) in documents {
            self.show_cursors_to(conn, id);
        }
        Ok(())
    }

    /// The path of every document whose file is there, and which files were `moved`
    /// just now, as the message that says so.
    async fn files(&self, moved: BTreeMap<String, String>) -> Result<String> {
        let documents = db::documents(&self.db, self.ctx.id).await?;
        let documents = self.in_open_commit(move |r, open, files| {
            let mut paths = BTreeMap::new();
            for id in documents {
                if let Some(path) = files.path(id)
                    && open_commit::text_of(r, open, &files, id)?.is_some()
                {
                    paths.insert(id, path.to_owned());
                }
            }
            Ok(paths)
        });
        let documents = documents.await?;
        let files = serde_json::json!({ "type": "files", "documents": documents, "moved": moved });
        Ok(files.to_string())
    }

    /// Reads something in the session's open commit, given which file is which.
    async fn in_open_commit<T: Send + 'static>(
        &self,
        read: impl FnOnce(&git2::Repository, ops::Open, ops::FileIds) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let open = db::open_commit(&self.db, self.ctx.id).await?;
        let read = move |r: &git2::Repository| {
            let open = ops::Open::read(r, open)?;
            read(r, open, open.file_ids(r)?)
        };
        self.ctx.repo.run(read).await
    }

    /// Starts sending the browser what happens in a file.
    async fn open(&mut self, conn: ConnId, path: &str) -> Result<()> {
        let Some((id, doc)) = self.document_of(path).await? else {
            self.send(conn, wire::opened(path, None));
            return Ok(());
        };
        doc.subscribers.insert(conn);
        let opened = wire::opened(path, Some((id, &whole(&doc.doc))));
        self.send(conn, opened);
        self.show_cursors_to(conn, id);
        Ok(())
    }

    /// Shows a newcomer to a document who is already there.
    fn show_cursors_to(&mut self, conn: ConnId, id: Uuid) {
        let others = self.conns.iter().filter(|(other, _)| **other != conn);
        let present: Vec<Vec<u8>> = others
            .filter_map(|(_, c)| Some(c.awareness.get(&id)?.1.clone()))
            .collect();
        for cursor in present {
            self.send(conn, wire::cursor(id, &cursor));
        }
    }

    /// Unsent edits from a page that is going away. Its connection may have
    /// brought some of them already.
    async fn edits(&mut self, user: &User, bytes: &[u8]) -> Result<()> {
        let mut result = Ok(());
        for (id, update) in wire::decode_edits(bytes)? {
            let edited = match self.load(id).await {
                Ok(Some(_)) => self.edit(None, user.clone(), id, update).await,
                // Of a file that is gone, there is nobody left to tell.
                Ok(None) => Ok(()),
                Err(e) => Err(e),
            };
            // One that fails doesn't keep the others from being stored.
            result = result.and(edited);
        }
        result
    }

    /// Stops sending the browser what happens in a document.
    fn let_go(&mut self, conn: ConnId, id: Uuid) {
        if let Some(doc) = self.docs.get_mut(&id) {
            doc.subscribers.remove(&conn);
        }
        let shown = self.conns.get_mut(&conn);
        if let Some((clients, _)) = shown.and_then(|c| c.awareness.remove(&id)) {
            self.announce_gone(id, conn, clients);
        }
    }

    /// The document, if the browser has it open.
    fn opened(&mut self, conn: ConnId, id: Uuid) -> Option<&mut LiveDoc> {
        let doc = self.docs.get_mut(&id)?;
        doc.subscribers.contains(&conn).then_some(doc)
    }

    /// Who is editing, if the browser has the document open and they may.
    fn editor(&mut self, conn: ConnId, id: Uuid) -> Option<User> {
        self.opened(conn, id)?;
        let conn = self.conns.get(&conn)?;
        conn.can_edit.then(|| conn.user.clone())
    }

    /// Stores, applies and relays an edit. Fails if it can't be stored or builds
    /// on edits that aren't here: connecting again sends whatever is missing.
    async fn edit(
        &mut self,
        from: Option<ConnId>,
        editor: User,
        id: Uuid,
        edit: &[u8],
    ) -> Result<()> {
        let db = self.db.clone();
        let doc = self.docs.get_mut(&id).context("no such document")?;
        match text::compare(edit, &doc.doc)? {
            Edit::New => {}
            Edit::Known => return Ok(()),
            Edit::Ahead => bail!("an edit builds on missing ones"),
        }
        db::store_update(&db, id, edit).await?;
        self.stored(from, editor, id, edit)
    }

    /// Applies and relays an edit that Postgres has.
    fn stored(&mut self, from: Option<ConnId>, editor: User, id: Uuid, edit: &[u8]) -> Result<()> {
        let doc = self.docs.get_mut(&id).context("no such document")?;
        let is_whole = text::apply(&doc.doc, edit)?;
        doc.edited(Some(editor));
        // Before relaying, which can find the last browser gone: without an autosave
        // to come, the documents are freed then.
        let now = Instant::now();
        let first = self.autosave.map_or(now, |(_, first)| first);
        self.autosave = Some(((now + AUTOSAVE_QUIET).min(first + AUTOSAVE_MAX), first));
        self.relay(id, from, &wire::edit(id, edit));
        ensure!(is_whole, "part of an edit builds on missing ones");
        Ok(())
    }

    /// Shows the others where the browser's cursor is.
    fn show_cursor(&mut self, conn: ConnId, id: Uuid, update: &[u8]) -> Result<()> {
        let Some(from) = self.conns.get(&conn) else {
            return Ok(());
        };
        let Some(cursor) = wire::cursor_as(update, &from.user.name)? else {
            return Ok(());
        };
        let user_id = from.user.id.clone();
        let in_use: HashSet<u64> = self
            .conns
            .values()
            .filter_map(|c| c.awareness.get(&id))
            .flat_map(|(clients, _)| clients.keys().copied())
            .collect();
        let Some(doc) = self.opened(conn, id) else {
            return Ok(());
        };
        if !doc.claim_cursor(&user_id, cursor.client, &in_use) {
            return Ok(());
        }
        self.relay(id, Some(conn), &wire::cursor(id, &cursor.update));
        if let Some(from) = self.conns.get_mut(&conn) {
            let (clients, latest) = from.awareness.entry(id).or_default();
            clients.insert(cursor.client, cursor.clock);
            *latest = cursor.update;
        }
        Ok(())
    }

    /// The document, read into memory if it isn't there yet. None if there is
    /// no such document, or its file isn't there as text.
    async fn load(&mut self, id: Uuid) -> Result<Option<&mut LiveDoc>> {
        if !self.docs.contains_key(&id) {
            let Some(stored) = db::load_document(&self.db, self.ctx.id, id).await? else {
                return Ok(None);
            };
            let text = self
                .in_open_commit(move |r, open, files| open_commit::text_of(r, open, &files, id));
            if text.await?.is_none() {
                return Ok(None);
            }
            let doc = text::read(&stored.snapshot, &stored.updates)?;
            self.docs.insert(id, LiveDoc::new(doc));
        }
        Ok(self.docs.get_mut(&id))
    }

    /// The document of a file, made if it has none yet. None if there is no
    /// such text file.
    async fn document_of(&mut self, path: &str) -> Result<Option<(Uuid, &mut LiveDoc)>> {
        let path = path.to_owned();
        let file = self.in_open_commit(move |r, open, files| {
            let Some(id) = files.at(&path) else {
                return Ok(None);
            };
            Ok(open_commit::text_of(r, open, &files, id)?.map(|text| (id, text)))
        });
        let Some((id, text)) = file.await? else {
            return Ok(None);
        };
        if self.load(id).await?.is_none() {
            let doc = Doc::new();
            doc.get_or_insert_text(TEXT)
                .insert(&mut doc.transact_mut(), 0, &text);
            db::create_document(&self.db, self.ctx.id, id, &whole(&doc)).await?;
            self.docs.insert(id, LiveDoc::new(doc));
        }
        Ok(self.docs.get_mut(&id).map(|doc| (id, doc)))
    }

    /// Autosaves every edited document to the session's open commit.
    async fn flush(&mut self) -> Result<()> {
        if self.recovering {
            self.recover().await?;
        }
        // The documents with edits that git doesn't have, the first edited first.
        let mut unsaved: Vec<(&Uuid, &LiveDoc, &Unsaved)> = self
            .docs
            .iter()
            .filter_map(|(id, doc)| Some((id, doc, doc.unsaved.as_ref()?)))
            .collect();
        if unsaved.is_empty() {
            self.autosave = None;
            return Ok(());
        }
        unsaved.sort_by_key(|(_, _, unsaved)| unsaved.since);
        let first = unsaved
            .iter()
            .find_map(|(_, _, unsaved)| unsaved.editors.first());
        let texts: Vec<(Uuid, String)> = unsaved
            .iter()
            .map(|(id, doc, _)| (**id, doc.text()))
            .collect();
        let typed = unsaved
            .iter()
            .map(|(id, doc, unsaved)| open_commit::Saved {
                id: **id,
                snapshot: whole(&doc.doc),
                authors: unsaved.editors.iter().map(|user| user.id.clone()).collect(),
            })
            .collect();
        let is_by_someone = first.is_some();

        // Who git says made an open commit is only for people looking into it there.
        let author = first.map_or_else(
            || Author::new("BMT Typst", "typst@berkeley.mt"),
            |u| {
                let placeholder = || format!("{}@users.noreply.id.berkeley.mt", u.id);
                Author::new(&u.name, &u.email.clone().unwrap_or_else(placeholder))
            },
        );
        let open = db::open_commit(&self.db, self.ctx.id).await?;
        let (open, saved) = self
            .ctx
            .repo
            .run(move |r| {
                let open = ops::Open::read(r, open)?;
                let files = open.file_ids(r)?;
                let mut changes = Vec::new();
                for (id, text) in texts {
                    let path = files.path(id).context("an edited file isn't there")?;
                    let crlf = ops::read_file(r, open.id, path)?
                        .is_some_and(|old| old.windows(2).any(|w| w == b"\r\n"));
                    let text = if crlf {
                        unix_lines(&text).replace('\n', "\r\n")
                    } else {
                        text
                    };
                    changes.push(Change::Put {
                        path: path.to_owned(),
                        content: text.into_bytes(),
                    });
                }
                Ok((open, ops::change_files(r, open, &changes, &author)?))
            })
            .await?;
        // Everything stored is in git with this; the snapshots alone are enough to resume.
        let (db, repo, session) = (&self.db, &self.ctx.repo, self.ctx.id);
        let now = open_commit::replace_typed(db, repo, session, open, saved, typed).await?;

        for doc in self.docs.values_mut() {
            doc.unsaved = None;
        }
        self.autosave = None;
        // What was typed can end a conflict, and the file follows main again.
        self.follow(now.documents, now.moved).await;
        if is_by_someone {
            db::record_edit(&self.db, self.ctx.id).await?;
        }
        self.broadcast_all(TREE_CHANGED);
        if self.conns.is_empty() {
            self.docs.clear();
        }
        Ok(())
    }

    /// Does to the documents in memory what was done to the stored ones, and
    /// tells whoever has them open.
    async fn follow(&mut self, documents: Vec<Followed>, moved: BTreeMap<String, String>) {
        let came_or_went = |followed: &Followed| followed.was_there != followed.is_there;
        let has_new_list = !moved.is_empty() || documents.iter().any(came_or_went);
        for Followed {
            id, is_there, edit, ..
        } in documents
        {
            let Some(doc) = self.docs.get_mut(&id) else {
                continue;
            };
            if let Some(edit) = &edit
                && !text::apply(&doc.doc, edit).unwrap_or(false)
            {
                tracing::error!(session = %self.ctx.id, %id, "a document isn't what is stored");
                return self.start_over();
            }
            if !is_there {
                self.docs.remove(&id);
            }
            // Last, as telling the last browser can find it gone, and then the
            // documents are freed.
            if let Some(edit) = edit {
                self.relay(id, None, &wire::edit(id, &edit));
            }
        }
        if !has_new_list {
            return;
        }
        match self.files(moved).await {
            Ok(files) => self.broadcast_all(files),
            Err(e) => {
                tracing::error!(session = %self.ctx.id, "listing the files: {e:#}");
                self.start_over();
            }
        }
    }

    fn announce_gone(&mut self, id: Uuid, from: ConnId, clients: HashMap<u64, u64>) {
        if clients.is_empty() {
            return;
        }
        let removal = wire::awareness_removal(clients.into_iter());
        self.relay(id, Some(from), &wire::cursor(id, &removal));
    }

    /// Tells everyone who has the document open, except the browser it is from.
    fn relay(&mut self, id: Uuid, from: Option<ConnId>, message: &[u8]) {
        let Some(doc) = self.docs.get(&id) else {
            return;
        };
        for conn in doc.subscribers.clone() {
            if Some(conn) != from {
                self.send(conn, message.to_vec());
            }
        }
    }

    fn send(&mut self, conn: ConnId, bytes: Vec<u8>) {
        self.deliver(conn, Out::Binary(bytes));
    }

    /// Tells a browser that may have missed the last autosave that everything is in git.
    fn tell_if_saved(&mut self, conn: ConnId) {
        if !self.recovering && self.docs.values().all(LiveDoc::is_saved) {
            self.deliver(conn, Out::Text(TREE_CHANGED.into()));
        }
    }

    fn broadcast_all(&mut self, text: impl Into<Cow<'static, str>>) {
        let text = text.into();
        let conns: Vec<ConnId> = self.conns.keys().copied().collect();
        for conn in conns {
            self.deliver(conn, Out::Text(text.clone()));
        }
    }

    fn deliver(&mut self, conn: ConnId, message: Out) {
        let Some(c) = self.conns.get(&conn) else {
            return;
        };
        // A browser that can't keep up is cut off; it reconnects and resyncs.
        if c.out.try_send(message).is_err() {
            self.leave(conn);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cursor_in_use_is_never_forgotten_to_make_room() {
        let mut doc = LiveDoc::new(Doc::new());
        let none = HashSet::new();
        assert!(doc.claim_cursor("grace", 7, &none));
        assert!(doc.claim_cursor("grace", 7, &none));
        assert!(!doc.claim_cursor("ada", 7, &none));

        let shown = HashSet::from([7]);
        for id in 100..100 + CURSORS_KEPT as u64 {
            assert!(doc.claim_cursor("grace", id, &shown));
        }
        assert!(!doc.claim_cursor("ada", 7, &none));
        let all: HashSet<u64> = doc.cursors["grace"].iter().copied().collect();
        assert!(
            !doc.claim_cursor("grace", 1, &all),
            "room made by forgetting a cursor in use"
        );
    }

    fn ada() -> User {
        User {
            id: "ada".into(),
            name: "Ada".into(),
            email: None,
            avatar_url: None,
            groups: sqlx::types::Json(Vec::new()),
        }
    }

    /// A session whose only browser has gone, which it hasn't noticed yet, with
    /// the document that browser had open and an edit to it.
    fn with_browser_gone() -> (Session, Uuid, Vec<u8>) {
        let dir = tempfile::tempdir().unwrap();
        let repo = || git2::Repository::init_bare(dir.path()).unwrap();
        let ctx = SessionCtx {
            id: Uuid::new_v4(),
            repo: RepoHandle::spawn(repo(), repo(), None),
        };
        let db = PgPool::connect_lazy("postgres://localhost/none").unwrap();
        let mut session = Session::new(ctx, db);
        let (out, gone) = mpsc::channel(1);
        drop(gone);
        let conn = Conn {
            user: ada(),
            can_edit: true,
            out,
            awareness: HashMap::new(),
            looking_at: None,
        };
        session.conns.insert(1, conn);
        let id = Uuid::new_v4();
        let doc = text::read(&text::whole(&Doc::new()), &[]).unwrap();
        let mut doc = LiveDoc::new(doc);
        doc.subscribers.insert(1);
        session.docs.insert(id, doc);

        let newer = Doc::new();
        let edit = text::set_text(&newer, "New.").unwrap();
        (session, id, edit.unwrap())
    }

    #[tokio::test]
    async fn the_last_browser_can_go_while_it_is_told_of_a_new_text() {
        let (mut session, id, edit) = with_browser_gone();
        let documents = vec![Followed {
            id,
            was_there: true,
            is_there: true,
            edit: Some(edit),
        }];
        session.follow(documents, BTreeMap::new()).await;
        assert!(session.conns.is_empty() && session.docs.is_empty());
    }

    #[tokio::test]
    async fn an_edit_is_autosaved_when_the_last_browser_turns_out_to_be_gone() {
        let (mut session, id, edit) = with_browser_gone();
        session.stored(None, ada(), id, &edit).unwrap();
        assert!(session.conns.is_empty());
        assert!(session.autosave.is_some() && !session.docs[&id].is_saved());
    }
}
