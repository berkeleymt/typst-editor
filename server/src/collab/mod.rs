//! Live editing. Each collaboration session has one task that owns its Yjs
//! documents: it applies and relays edits, logs them to Postgres so a restart
//! loses nothing, and autosaves changed files to the session's git ref.

mod wire;

use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use futures_util::future::BoxFuture;
use serde::Serialize;
use sqlx::PgPool;
use tokio::{
    sync::{mpsc, oneshot},
    time::Instant,
};
use uuid::Uuid;
use wire::Kind;
use yrs::{
    Doc, GetString, ReadTxn, StateVector, Text, Transact, Update,
    updates::{decoder::Decode, encoder::Encode},
};

use crate::{
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Author, Change},
    },
};

/// The shared text inside each document; the web app uses the same name.
const TEXT: &str = "content";
/// Autosave this long after the last edit…
const AUTOSAVE_QUIET: Duration = Duration::from_secs(2);
/// …but at least this often while edits keep coming.
const AUTOSAVE_MAX: Duration = Duration::from_secs(10);
/// Autosave early, which folds the update log into the snapshot, once it is this long.
const COMPACT_AFTER: usize = 200;

pub type ConnId = u64;

/// What the session task needs to know about its session.
#[derive(Clone)]
pub struct SessionCtx {
    pub id: Uuid,
    pub repo: RepoHandle,
    pub refname: String,
}

/// A message for one browser.
pub enum Out {
    Binary(Vec<u8>),
    Text(Cow<'static, str>),
}

/// The file tree may have changed; reload it.
const TREE_CHANGED: &str = r#"{"type":"tree"}"#;

/// The answer to `Cmd::Received`.
const RECEIVED: &str = "received";

pub enum Reset {
    /// These files or folders were deleted, moved or overwritten in git.
    Paths(Vec<String>),
    /// A file or folder was renamed in git.
    Moved { from: String, to: String },
    /// The session ref moved (a commit merged in outside changes).
    Reconcile,
}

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
    /// A browser asks to hear when everything it sent before this is stored.
    Received {
        conn: ConnId,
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
    /// The session was discarded: drop everyone and stop.
    Close,
}

/// Runs once the session's live edits are in git (or with why they aren't),
/// and says how git changed underneath the live documents. What it gives
/// besides is called once they match.
type Job = Box<dyn FnOnce(Result<()>) -> BoxFuture<'static, (Option<Reset>, Answer)> + Send>;
type Answer = Box<dyn FnOnce() + Send>;

pub struct Collab {
    db: PgPool,
    sessions: Mutex<HashMap<Uuid, mpsc::Sender<Cmd>>>,
    next_conn: Mutex<ConnId>,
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

    /// Answers once every edit sent before this is stored.
    pub async fn confirm(&self) {
        let _ = self.session.send(Cmd::Received { conn: self.conn }).await;
    }
}

impl Collab {
    pub fn new(db: PgPool) -> Arc<Self> {
        Arc::new(Self {
            db,
            sessions: Mutex::default(),
            next_conn: Mutex::new(0),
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
        let conn = {
            let mut next = self.next_conn.lock().unwrap();
            *next += 1;
            *next
        };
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

    /// Writes every live edit to the session's git ref now.
    pub async fn flush(&self, ctx: &SessionCtx) -> Result<()> {
        let (done, result) = oneshot::channel();
        let sent = self.session(ctx).send(Cmd::Flush { done }).await;
        sent.ok().context("the session task stopped")?;
        result.await.context("the session task stopped")?
    }

    /// Runs `f` on the session's git ref with nothing else touching it: live
    /// edits are written to git first, and no edit is applied until `f` is
    /// done and the live documents match what it left in git.
    pub async fn exclusive<T, Fut>(
        &self,
        ctx: &SessionCtx,
        f: impl FnOnce() -> Fut + Send + 'static,
    ) -> Result<T>
    where
        T: Send + 'static,
        Fut: Future<Output = (T, Option<Reset>)> + Send + 'static,
    {
        let (done, result) = oneshot::channel();
        let job: Job = Box::new(move |flushed| {
            Box::pin(async move {
                let (value, reset) = match flushed {
                    Ok(()) => {
                        let (value, reset) = f().await;
                        (Ok(value), reset)
                    }
                    Err(e) => (Err(e), None),
                };
                let answer: Answer = Box::new(move || {
                    let _ = done.send(value);
                });
                (reset, answer)
            })
        });
        let sent = self.session(ctx).send(Cmd::Exclusive { job }).await;
        sent.ok().context("the session task stopped")?;
        result.await.context("the session task stopped")?
    }

    /// Tells every browser connected to the session something, as JSON text.
    pub async fn notify(&self, session_id: Uuid, text: String) {
        let session = self.sessions.lock().unwrap().get(&session_id).cloned();
        if let Some(session) = session {
            let _ = session.send(Cmd::Notify { text }).await;
        }
    }

    /// The session is closed: stop its task. Anyone still connected is cut off.
    pub async fn close(&self, session_id: Uuid) {
        let session = self.sessions.lock().unwrap().remove(&session_id);
        if let Some(session) = session {
            let _ = session.send(Cmd::Close).await;
        }
    }
}

struct Conn {
    user: User,
    can_edit: bool,
    out: mpsc::Sender<Out>,
    /// Per document: the awareness clients this browser announced, with their
    /// latest clocks, and its latest announcement to replay to newcomers.
    awareness: HashMap<String, (HashMap<u64, u64>, Vec<u8>)>,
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

struct LiveDoc {
    doc_id: Uuid,
    doc: Doc,
    subscribers: HashSet<ConnId>,
    /// Updates logged since the last snapshot.
    logged: usize,
    /// An update could not be logged. The next one logged is the whole
    /// document, and until then it isn't written to git either.
    log_incomplete: bool,
    /// Edited since the last autosave to git.
    dirty: bool,
    /// The ids of the people who edited it since the last autosave.
    editors: Vec<String>,
    /// The awareness clients each person last used, by user id. Kept after
    /// they disconnect, since they come back with the same one.
    cursors: HashMap<String, VecDeque<u64>>,
}

/// How many of someone's awareness clients to remember per document.
const CURSORS_KEPT: usize = 32;

impl LiveDoc {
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
        self.doc
            .get_or_insert_text(TEXT)
            .get_string(&self.doc.transact())
    }

    fn snapshot(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }
}

struct Session {
    ctx: SessionCtx,
    db: PgPool,
    conns: HashMap<ConnId, Conn>,
    docs: HashMap<String, LiveDoc>,
    /// Everyone who edited since the last autosave, first editor first.
    editors: Vec<User>,
    /// When the pending autosave is due, and when its first edit arrived.
    autosave: Option<(Instant, Instant)>,
    /// Browsers to answer once no edit is missing from the log.
    asking: HashSet<ConnId>,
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
            editors: Vec::new(),
            autosave: None,
            asking: HashSet::new(),
            people_changed: false,
            recovering: true,
        }
    }

    async fn run(mut self, mut inbox: mpsc::Receiver<Cmd>) {
        if let Err(e) = self.flush().await {
            tracing::error!(session = %self.ctx.id, "recovering live edits: {e:#}");
            // The edits are still in Postgres; try again shortly.
            let now = Instant::now();
            self.autosave = Some((now + AUTOSAVE_MAX, now));
        }
        loop {
            let due = self.autosave.map(|(due, _)| due);
            tokio::select! {
                cmd = inbox.recv() => match cmd {
                    // Dropping `self` drops every browser's channel, which ends its socket.
                    Some(Cmd::Close) | None => break,
                    Some(cmd) => self.handle(cmd).await,
                },
                _ = async { tokio::time::sleep_until(due.unwrap()).await }, if due.is_some() => {
                    if let Err(e) = self.flush().await {
                        tracing::error!(session = %self.ctx.id, "autosave: {e:#}");
                        // The edits are still in Postgres; try again shortly.
                        let now = Instant::now();
                        self.autosave = Some((now + AUTOSAVE_MAX, now));
                    }
                }
            }
            if !self.docs.values().any(|d| d.log_incomplete) {
                for conn in std::mem::take(&mut self.asking) {
                    self.deliver(conn, Out::Text(RECEIVED.into()));
                    self.tell_if_saved(conn);
                }
            }
            // Again if telling them cut someone off.
            while std::mem::take(&mut self.people_changed) {
                self.broadcast_all(self.people());
            }
        }
    }

    /// After a restart: loads edits logged to Postgres but never autosaved to git.
    async fn recover(&mut self) -> Result<()> {
        for path in db::live_docs_with_updates(&self.db, self.ctx.id).await? {
            if self.load(&path).await?
                && let Some(doc) = self.docs.get_mut(&path)
            {
                doc.dirty = true;
            }
        }
        self.recovering = false;
        Ok(())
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
                    tracing::warn!(session = %self.ctx.id, "bad frame: {e:#}");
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
            Cmd::Received { conn } => {
                // What someone who can only view sends is dropped, so it is never confirmed.
                if self.conns.get(&conn).is_some_and(|c| c.can_edit) {
                    self.asking.insert(conn);
                }
            }
            Cmd::Flush { done } => {
                let _ = done.send(self.flush().await);
            }
            Cmd::Notify { text } => self.broadcast_all(text),
            Cmd::Close => unreachable!("handled by `run`"),
            Cmd::Exclusive { job } => {
                let flushed = self.flush().await;
                let (reset, answer) = job(flushed).await;
                if let Some(reset) = reset {
                    if let Err(e) = self.reset(reset).await {
                        tracing::error!(session = %self.ctx.id, "resetting live documents: {e:#}");
                    }
                    self.broadcast_all(TREE_CHANGED);
                }
                // Only now: were the server to die between a rename's answer
                // and its document moving along, offline edits couldn't follow.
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
        for (path, (clients, _)) in gone.awareness {
            self.announce_gone(&path, conn, clients);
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
        let frame = wire::decode(bytes)?;
        let path = frame.path;
        match frame.kind {
            Kind::Open => {
                // A browser reopening a file names the document its saved copy
                // belongs to. If that document was renamed meanwhile, point the
                // browser to it so its unsent edits follow the file.
                let held = Uuid::from_slice(frame.payload).ok();
                let here = self.load(path).await?;
                if let Some(held) = held
                    && self.docs.get(path).is_none_or(|d| d.doc_id != held)
                    && let Some(now) = db::live_doc_path(&self.db, self.ctx.id, held).await?
                    && now != path
                {
                    self.send(conn, wire::encode(Kind::Moved, path, now.as_bytes()));
                    return Ok(());
                }
                if !here {
                    self.send(conn, wire::encode(Kind::Close, path, &[]));
                    return Ok(());
                }
                let doc = self.docs.get_mut(path).expect("just loaded");
                doc.subscribers.insert(conn);
                let hello = wire::encode(Kind::Open, path, doc.doc_id.as_bytes());
                // Show the newcomer who is already here.
                let present: Vec<Vec<u8>> = self
                    .conns
                    .iter()
                    .filter(|(id, _)| **id != conn)
                    .filter_map(|(_, c)| c.awareness.get(path))
                    .map(|(_, latest)| wire::encode(Kind::Awareness, path, latest))
                    .collect();
                // Without a saved copy it has nothing to show until it gets the
                // text, so don't wait for it to ask.
                let text = held.is_none().then(|| {
                    let state = doc
                        .doc
                        .transact()
                        .encode_state_as_update_v1(&StateVector::default());
                    wire::encode(Kind::Update, path, &state)
                });
                self.send(conn, hello);
                if let Some(text) = text {
                    self.send(conn, text);
                }
                for frame in present {
                    self.send(conn, frame);
                }
            }
            Kind::StateVector => {
                let Some(doc) = self
                    .docs
                    .get(path)
                    .filter(|d| d.subscribers.contains(&conn))
                else {
                    return Ok(());
                };
                let theirs = StateVector::decode_v1(frame.payload)?;
                let (diff, ours) = {
                    let txn = doc.doc.transact();
                    (txn.encode_diff_v1(&theirs), txn.state_vector().encode_v1())
                };
                self.send(conn, wire::encode(Kind::Update, path, &diff));
                // And ask for what the browser has that we don't (offline edits).
                self.send(conn, wire::encode(Kind::StateVector, path, &ours));
            }
            Kind::Update => {
                let Some(editor) = self
                    .conns
                    .get(&conn)
                    .filter(|c| c.can_edit)
                    .map(|c| c.user.clone())
                else {
                    return Ok(());
                };
                let Some(doc) = self
                    .docs
                    .get_mut(path)
                    .filter(|d| d.subscribers.contains(&conn))
                else {
                    return Ok(());
                };
                if !apply_update(&doc.doc, frame.payload)? {
                    // Nothing new (a resend); don't log or relay it.
                    return Ok(());
                }
                // The edit is in the document now, so whatever happens to the
                // log, everyone else gets it and an autosave is due.
                let logged = if doc.log_incomplete {
                    let whole = doc.snapshot();
                    db::append_live_update(&self.db, self.ctx.id, path, &whole).await
                } else {
                    db::append_live_update(&self.db, self.ctx.id, path, frame.payload).await
                };
                doc.log_incomplete = logged.is_err();
                if let Err(e) = logged {
                    tracing::error!(session = %self.ctx.id, path, "logging an edit: {e:#}");
                }
                doc.logged += 1;
                doc.dirty = true;
                if !doc.editors.contains(&editor.id) {
                    doc.editors.push(editor.id.clone());
                }
                let others: Vec<ConnId> = doc
                    .subscribers
                    .iter()
                    .copied()
                    .filter(|c| *c != conn)
                    .collect();
                let save_now = doc.logged >= COMPACT_AFTER;
                for other in others {
                    self.send(other, bytes.to_vec());
                }
                if !self.editors.iter().any(|u| u.id == editor.id) {
                    self.editors.push(editor);
                }
                let now = Instant::now();
                let first = self.autosave.map_or(now, |(_, first)| first);
                self.autosave = Some(((now + AUTOSAVE_QUIET).min(first + AUTOSAVE_MAX), first));
                // Not compacting alone: an empty log tells `load` the document is no newer than git.
                if save_now {
                    self.flush().await?;
                }
            }
            Kind::Awareness => {
                let Some(from) = self.conns.get(&conn) else {
                    return Ok(());
                };
                let Some(cursor) = wire::cursor_as(frame.payload, &from.user.name)? else {
                    return Ok(());
                };
                let user_id = from.user.id.clone();
                let in_use: HashSet<u64> = self
                    .conns
                    .values()
                    .filter_map(|c| c.awareness.get(path))
                    .flat_map(|(clients, _)| clients.keys().copied())
                    .collect();
                let (Some(doc), Some(from)) = (
                    self.docs
                        .get_mut(path)
                        .filter(|d| d.subscribers.contains(&conn)),
                    self.conns.get_mut(&conn),
                ) else {
                    return Ok(());
                };
                if !doc.claim_cursor(&user_id, cursor.client, &in_use) {
                    return Ok(());
                }
                let shown = wire::encode(Kind::Awareness, path, &cursor.update);
                let entry = from.awareness.entry(path.to_owned()).or_default();
                entry.0.insert(cursor.client, cursor.clock);
                entry.1 = cursor.update;
                let others: Vec<ConnId> = doc
                    .subscribers
                    .iter()
                    .copied()
                    .filter(|c| *c != conn)
                    .collect();
                for other in others {
                    self.send(other, shown.clone());
                }
            }
            // Only the server says where a file went.
            Kind::Moved => {}
            Kind::Close => {
                if let Some(doc) = self.docs.get_mut(path) {
                    doc.subscribers.remove(&conn);
                }
                if let Some((clients, _)) = self
                    .conns
                    .get_mut(&conn)
                    .and_then(|c| c.awareness.remove(path))
                {
                    self.announce_gone(path, conn, clients);
                }
            }
        }
        Ok(())
    }

    /// Makes sure the document is in memory. `false` if there is no such text file.
    async fn load(&mut self, path: &str) -> Result<bool> {
        if self.docs.contains_key(path) {
            return Ok(true);
        }
        let doc = Doc::new();
        let (doc_id, logged) = match db::load_live_doc(&self.db, self.ctx.id, path).await? {
            Some(stored) => {
                {
                    let mut txn = doc.transact_mut();
                    txn.apply_update(Update::decode_v1(&stored.snapshot)?)?;
                    for update in &stored.updates {
                        txn.apply_update(Update::decode_v1(update)?)?;
                    }
                }
                // With nothing logged since its snapshot, the document was last
                // equal to git; if git has moved since (a commit merged outside
                // changes, an upload), follow it. Logged updates are edits git
                // doesn't have yet, so then the document is the newer one.
                if stored.updates.is_empty() {
                    match self.read_from_git(path).await? {
                        None => {
                            db::delete_live_doc(&self.db, self.ctx.id, path).await?;
                            return Ok(false);
                        }
                        Some(text) => {
                            if set_text(&doc, &text)? {
                                let snapshot = doc
                                    .transact()
                                    .encode_state_as_update_v1(&StateVector::default());
                                db::compact_live_doc(&self.db, self.ctx.id, path, &snapshot)
                                    .await?;
                            }
                        }
                    }
                }
                (stored.doc_id, stored.updates.len())
            }
            None => {
                let Some(text) = self.read_from_git(path).await? else {
                    return Ok(false);
                };
                doc.get_or_insert_text(TEXT)
                    .insert(&mut doc.transact_mut(), 0, &text);
                let doc_id = Uuid::new_v4();
                let snapshot = doc
                    .transact()
                    .encode_state_as_update_v1(&StateVector::default());
                db::create_live_doc(&self.db, self.ctx.id, path, doc_id, &snapshot).await?;
                (doc_id, 0)
            }
        };
        self.docs.insert(
            path.to_owned(),
            LiveDoc {
                doc_id,
                doc,
                subscribers: HashSet::new(),
                logged,
                log_incomplete: false,
                dirty: false,
                editors: Vec::new(),
                cursors: HashMap::new(),
            },
        );
        Ok(true)
    }

    /// The file at the session's tip, if it exists and is text, with `\n` line
    /// endings: the editor drops each `\r`, so its offsets would not match a
    /// text that kept them. `flush` puts `\r\n` back.
    async fn read_from_git(&self, path: &str) -> Result<Option<String>> {
        let refname = self.ctx.refname.clone();
        let path = path.to_owned();
        let bytes = self
            .ctx
            .repo
            .run(move |r| ops::read_file(r, ops::ref_head(r, &refname)?, &path))
            .await?;
        Ok(bytes
            .and_then(|b| String::from_utf8(b).ok())
            .map(|text| unix_lines(&text)))
    }

    /// Autosaves every edited document to the session's git ref.
    async fn flush(&mut self) -> Result<()> {
        if self.recovering {
            self.recover().await?;
        }
        // Postgres comes before git: after a crash, documents are put together
        // from what is there, and one that lacks edits git has would undo or
        // repeat them.
        for (path, doc) in &mut self.docs {
            if doc.log_incomplete {
                db::append_live_update(&self.db, self.ctx.id, path, &doc.snapshot()).await?;
                doc.log_incomplete = false;
            }
        }
        let texts: Vec<(String, String)> = self
            .docs
            .iter()
            .filter(|(_, d)| d.dirty)
            .map(|(path, d)| (path.clone(), d.text()))
            .collect();
        if texts.is_empty() {
            self.autosave = None;
            return Ok(());
        }

        // Autosaves are squashed away at commit; who wrote one only matters for `git log` on the ref.
        let author = self.editors.first().map_or_else(
            || Author::new("BMT Typst", "typst@berkeley.mt"),
            |u| {
                let placeholder = || format!("{}@users.noreply.id.berkeley.mt", u.id);
                Author::new(&u.name, &u.email.clone().unwrap_or_else(placeholder))
            },
        );
        let refname = self.ctx.refname.clone();
        self.ctx
            .repo
            .run(move |r| {
                let tip = ops::ref_head(r, &refname)?;
                let mut changes = Vec::new();
                for (path, text) in texts {
                    let crlf = ops::read_file(r, tip, &path)?
                        .is_some_and(|old| old.windows(2).any(|w| w == b"\r\n"));
                    let text = if crlf {
                        unix_lines(&text).replace('\n', "\r\n")
                    } else {
                        text
                    };
                    changes.push(Change::Put {
                        path,
                        content: text.into_bytes(),
                    });
                }
                ops::commit_changes(r, &refname, &changes, &author, ops::AUTOSAVE)
            })
            .await?;

        if !std::mem::take(&mut self.editors).is_empty() {
            db::record_edit(&self.db, self.ctx.id).await?;
        }
        for (path, doc) in self.docs.iter_mut().filter(|(_, d)| d.dirty) {
            // Everything logged is in git now; the snapshot alone is enough to resume.
            db::compact_live_doc(&self.db, self.ctx.id, path, &doc.snapshot()).await?;
            doc.logged = 0;
            doc.dirty = false;
            let editors = std::mem::take(&mut doc.editors);
            db::record_file_edits(&self.db, self.ctx.id, path, &editors).await?;
        }
        self.autosave = None;
        self.broadcast_all(TREE_CHANGED);
        if self.conns.is_empty() {
            self.docs.clear();
        }
        Ok(())
    }

    /// Brings the documents in memory in line with git. The stored documents
    /// of files nobody has open are left alone and brought in line when next
    /// opened (see `load`): forgetting them would give the file a new document,
    /// and a browser holding unsent edits to the old one would discard them.
    async fn reset(&mut self, reset: Reset) -> Result<()> {
        match reset {
            Reset::Paths(paths) => {
                for changed in &paths {
                    let folder = format!("{changed}/");
                    let open: Vec<String> = self
                        .docs
                        .keys()
                        .filter(|p| *p == changed || p.starts_with(&folder))
                        .cloned()
                        .collect();
                    for path in &open {
                        match self.read_from_git(path).await? {
                            None => self.drop_doc(path),
                            // Overwritten (an upload, a restored version): an edit like any other.
                            Some(text) => self.replace_text(path, &text).await?,
                        }
                    }
                }
            }
            Reset::Moved { from, to } => {
                let folder = format!("{from}/");
                let open: Vec<String> = self
                    .docs
                    .keys()
                    .filter(|p| **p == from || p.starts_with(&folder))
                    .cloned()
                    .collect();
                db::move_live_docs(&self.db, self.ctx.id, &from, &to).await?;
                // Whoever has a moved file open is told where it went; the
                // document is loaded again under its new name when they follow.
                for path in open {
                    let Some(doc) = self.docs.remove(&path) else {
                        continue;
                    };
                    let now = format!("{to}{}", &path[from.len()..]);
                    let frame = wire::encode(Kind::Moved, &path, now.as_bytes());
                    for conn in doc.subscribers {
                        self.send(conn, frame.clone());
                        if let Some(c) = self.conns.get_mut(&conn) {
                            c.awareness.remove(&path);
                        }
                    }
                }
            }
            Reset::Reconcile => {
                let paths: Vec<String> = self.docs.keys().cloned().collect();
                for path in &paths {
                    match self.read_from_git(path).await? {
                        None => self.drop_doc(path),
                        Some(text) => self.replace_text(path, &text).await?,
                    }
                }
            }
        }
        Ok(())
    }

    /// Makes the document say `text`, as an edit everyone following it receives.
    async fn replace_text(&mut self, path: &str, text: &str) -> Result<()> {
        let Some(doc) = self.docs.get_mut(path) else {
            return Ok(());
        };
        let before = doc.doc.transact().state_vector();
        if !set_text(&doc.doc, text)? {
            return Ok(());
        }
        let update = doc.doc.transact().encode_diff_v1(&before);
        let snapshot = doc.snapshot();
        let subscribers: Vec<ConnId> = doc.subscribers.iter().copied().collect();
        doc.logged = 0;
        db::compact_live_doc(&self.db, self.ctx.id, path, &snapshot).await?;
        let frame = wire::encode(Kind::Update, path, &update);
        for conn in subscribers {
            self.send(conn, frame.clone());
        }
        Ok(())
    }

    fn drop_doc(&mut self, path: &str) {
        let Some(doc) = self.docs.remove(path) else {
            return;
        };
        let frame = wire::encode(Kind::Close, path, &[]);
        for conn in doc.subscribers {
            self.send(conn, frame.clone());
            if let Some(c) = self.conns.get_mut(&conn) {
                c.awareness.remove(path);
            }
        }
    }

    fn announce_gone(&mut self, path: &str, from: ConnId, clients: HashMap<u64, u64>) {
        if clients.is_empty() {
            return;
        }
        let Some(doc) = self.docs.get(path) else {
            return;
        };
        let frame = wire::encode(
            Kind::Awareness,
            path,
            &wire::awareness_removal(clients.into_iter()),
        );
        let others: Vec<ConnId> = doc
            .subscribers
            .iter()
            .copied()
            .filter(|c| *c != from)
            .collect();
        for conn in others {
            self.send(conn, frame.clone());
        }
    }

    fn send(&mut self, conn: ConnId, bytes: Vec<u8>) {
        self.deliver(conn, Out::Binary(bytes));
    }

    /// Tells a browser that may have missed the last autosave that everything is in git.
    fn tell_if_saved(&mut self, conn: ConnId) {
        if !self.recovering && !self.docs.values().any(|d| d.dirty) {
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

fn unix_lines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Makes the document read `text` by replacing only the parts that differ, so
/// that edits made elsewhere to the rest of it still land where they were
/// typed. Says whether anything changed.
fn set_text(doc: &Doc, text: &str) -> Result<bool> {
    let shared = doc.get_or_insert_text(TEXT);
    let mut txn = doc.transact_mut();
    let current = shared.get_string(&txn);
    if current == text {
        return Ok(false);
    }
    // Without a newline at its end, a last line that text is added after would
    // count as changed, and could be matched with a later copy of itself. So
    // both get one for now.
    let with_newline = |text: &str| {
        let end = if text.ends_with('\n') { "" } else { "\n" };
        format!("{text}{end}")
    };
    let (old, new) = (with_newline(&current), with_newline(text));
    let parts = changed_parts(&old, &new)?;
    if old != current {
        shared.insert(&mut txn, current.len() as u32, "\n");
    }
    // Last change first, so the offsets of those before it stay right.
    for (at, old, new) in parts.into_iter().rev() {
        // Offsets are in UTF-8 bytes (yrs's default), cut at character boundaries.
        let prefix: usize = old
            .chars()
            .zip(new.chars())
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf8())
            .sum();
        let suffix: usize = old[prefix..]
            .chars()
            .rev()
            .zip(new[prefix..].chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf8())
            .sum();
        let start = (at + prefix) as u32;
        let removed = old.len() - prefix - suffix;
        if removed > 0 {
            shared.remove_range(&mut txn, start, removed as u32);
        }
        let inserted = &new[prefix..new.len() - suffix];
        if !inserted.is_empty() {
            shared.insert(&mut txn, start, inserted);
        }
    }
    if new != text {
        shared.remove_range(&mut txn, text.len() as u32, 1);
    }
    Ok(true)
}

/// The lines that differ, as (offset in `old`, old text, new text), in order.
/// Lines changed one for one are separate parts.
fn changed_parts<'a>(old: &'a str, new: &'a str) -> Result<Vec<(usize, &'a str, &'a str)>> {
    let mut options = git2::DiffOptions::new();
    options.context_lines(0).interhunk_lines(0).force_text(true);
    let patch = git2::Patch::from_buffers(
        old.as_bytes(),
        None,
        new.as_bytes(),
        None,
        Some(&mut options),
    )?;
    let (old_lines, new_lines) = (line_offsets(old), line_offsets(new));
    // Git counts lines from 1, and names the line before when there are none.
    let first = |start: u32, count: u32| (start - u32::from(count > 0)) as usize;
    let mut parts = Vec::new();
    for i in 0..patch.num_hunks() {
        let (hunk, _) = patch.hunk(i)?;
        let (o, n) = (
            first(hunk.old_start(), hunk.old_lines()),
            first(hunk.new_start(), hunk.new_lines()),
        );
        let (o_len, n_len) = (hunk.old_lines() as usize, hunk.new_lines() as usize);
        if o_len == n_len {
            parts.extend((0..o_len).map(|k| {
                (
                    old_lines[o + k],
                    &old[old_lines[o + k]..old_lines[o + k + 1]],
                    &new[new_lines[n + k]..new_lines[n + k + 1]],
                )
            }));
        } else {
            parts.push((
                old_lines[o],
                &old[old_lines[o]..old_lines[o + o_len]],
                &new[new_lines[n]..new_lines[n + n_len]],
            ));
        }
    }
    Ok(parts)
}

/// Where each line starts, and where the last one ends.
fn line_offsets(text: &str) -> Vec<usize> {
    let mut end = 0;
    std::iter::once(0)
        .chain(text.split_inclusive('\n').map(|line| {
            end += line.len();
            end
        }))
        .collect()
}

/// Applies a browser's update and says whether it changed the document.
/// Deleting text adds nothing to the state vector, only to the delete set,
/// so both are compared.
fn apply_update(doc: &Doc, update: &[u8]) -> Result<bool, anyhow::Error> {
    let before = doc.transact().snapshot();
    doc.transact_mut()
        .apply_update(Update::decode_v1(update)?)?;
    Ok(doc.transact().snapshot() != before)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{GetString, Text};

    /// The update a browser would send for `edit`, and the browser's document after it.
    fn edit(browser: &Doc, edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut)) -> Vec<u8> {
        let before = browser.transact().state_vector();
        let text = browser.get_or_insert_text("content");
        let mut txn = browser.transact_mut();
        edit(&text, &mut txn);
        txn.encode_diff_v1(&before)
    }

    fn content(doc: &Doc) -> String {
        doc.get_or_insert_text("content")
            .get_string(&doc.transact())
    }

    #[test]
    fn a_cursor_in_use_is_never_forgotten_to_make_room() {
        let mut doc = LiveDoc {
            doc_id: Uuid::nil(),
            doc: Doc::new(),
            subscribers: HashSet::new(),
            logged: 0,
            log_incomplete: false,
            dirty: false,
            editors: Vec::new(),
            cursors: HashMap::new(),
        };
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

    #[test]
    fn a_deletion_alone_counts_as_a_change() {
        let browser = Doc::new();
        let server = Doc::new();
        let typed = edit(&browser, |text, txn| text.insert(txn, 0, "hello world"));
        assert!(apply_update(&server, &typed).unwrap());

        let deleted = edit(&browser, |text, txn| text.remove_range(txn, 5, 6));
        assert!(apply_update(&server, &deleted).unwrap());
        assert_eq!(content(&server), "hello");
    }

    #[test]
    fn a_resend_is_not_a_change() {
        let browser = Doc::new();
        let server = Doc::new();
        let typed = edit(&browser, |text, txn| text.insert(txn, 0, "hello world"));
        let deleted = edit(&browser, |text, txn| text.remove_range(txn, 0, 6));
        assert!(apply_update(&server, &typed).unwrap());
        assert!(apply_update(&server, &deleted).unwrap());
        assert!(!apply_update(&server, &typed).unwrap());
        assert!(!apply_update(&server, &deleted).unwrap());
        assert_eq!(content(&server), "world");
    }
}
