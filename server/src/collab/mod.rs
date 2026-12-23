//! Live editing. Each collaboration session has one task that owns its Yjs
//! documents: it stores each edit in Postgres, applies and relays it, and
//! autosaves changed files to the session's open commit. Postgres has everything
//! that was applied, so when something fails, the browsers concerned are cut off
//! and catch up as they connect again.

mod old_tabs;
pub mod text;
mod wire;

use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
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

use self::old_tabs::Kind;
use crate::{
    db::{self, User},
    git::{
        RepoHandle,
        ops::{self, Author, Change, Document, Documents},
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

/// The answer to `Cmd::Received`.
const RECEIVED: &str = "received";

enum Cmd {
    Join {
        conn: ConnId,
        user: User,
        can_edit: bool,
        names: Names,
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

/// What a browser calls documents.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Names {
    Ids,
    /// It is a tab from before they had ids of their own.
    Paths,
}

/// Runs once the session's live edits are in git (or with why they aren't),
/// and says how git changed underneath the live documents. What it gives
/// besides is called once they match.
type Job = Box<dyn FnOnce(Result<()>) -> BoxFuture<'static, (Option<Replaced>, Answer)> + Send>;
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

    pub async fn join(
        &self,
        ctx: &SessionCtx,
        user: User,
        can_edit: bool,
        names: Names,
    ) -> Result<Connection> {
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
                names,
                out: out_tx,
            })
            .await
            .ok()
            .context("the session task stopped")?;
        Ok(Connection { conn, session, out })
    }

    /// Stores and applies what a browser couldn't be sure had arrived.
    pub async fn edits(&self, ctx: &SessionCtx, user: User, bytes: Vec<u8>) -> Result<()> {
        let (done, result) = oneshot::channel();
        let sent = self
            .session(ctx)
            .send(Cmd::Edits { user, bytes, done })
            .await;
        sent.ok().context("the session task stopped")?;
        result.await.context("the session task stopped")?
    }

    /// Writes every live edit to the session's open commit now.
    pub async fn flush(&self, ctx: &SessionCtx) -> Result<()> {
        let (done, result) = oneshot::channel();
        let sent = self.session(ctx).send(Cmd::Flush { done }).await;
        sent.ok().context("the session task stopped")?;
        result.await.context("the session task stopped")?
    }

    /// Runs `f` on the session's open commit with nothing else touching it: live
    /// edits are written to git first, and no edit is applied until `f` is
    /// done and the live documents match what it left in git.
    pub async fn exclusive<T, Fut>(
        &self,
        ctx: &SessionCtx,
        f: impl FnOnce() -> Fut + Send + 'static,
    ) -> Result<T>
    where
        T: Send + 'static,
        Fut: Future<Output = (T, Option<Replaced>)> + Send + 'static,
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
}

struct Conn {
    user: User,
    can_edit: bool,
    names: Names,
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

/// Whether the last autosave to git has everything in a document.
enum Saved {
    InGit,
    NotYet {
        since: Instant,
        /// Who made the edits, first editor first. Nobody, for edits recovered after
        /// a restart: who made those isn't known any more.
        editors: Vec<User>,
    },
}

impl Saved {
    fn edited(&mut self, by: Option<User>) {
        if let Self::InGit = self {
            *self = Self::NotYet {
                since: Instant::now(),
                editors: Vec::new(),
            };
        }
        if let Self::NotYet { editors, .. } = self
            && let Some(by) = by
            && !editors.iter().any(|user| user.id == by.id)
        {
            editors.push(by);
        }
    }
}

struct LiveDoc {
    /// What its file is called now.
    path: String,
    doc: Doc,
    subscribers: HashSet<ConnId>,
    saved: Saved,
    /// The awareness clients each person last used, by user id. Kept after
    /// they disconnect, since they come back with the same one.
    cursors: HashMap<String, VecDeque<u64>>,
}

/// How many of someone's awareness clients to remember per document.
const CURSORS_KEPT: usize = 32;

impl LiveDoc {
    fn new(path: String, doc: Doc) -> Self {
        Self {
            path,
            doc,
            subscribers: HashSet::new(),
            saved: Saved::InGit,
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
        matches!(self.saved, Saved::InGit)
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
            tokio::select! {
                cmd = inbox.recv() => match cmd {
                    // Dropping `self` drops every browser's channel, which ends its socket.
                    None => break,
                    Some(cmd) => self.handle(cmd).await,
                },
                _ = async { tokio::time::sleep_until(due.unwrap()).await }, if due.is_some() => {
                    self.autosave_now("autosave").await;
                }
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
            if self.load(id).await?
                && let Some(doc) = self.docs.get_mut(&id)
            {
                doc.saved.edited(None);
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
                names,
                out,
            } => {
                self.conns.insert(
                    conn,
                    Conn {
                        user,
                        can_edit,
                        names,
                        out,
                        awareness: HashMap::new(),
                        looking_at: None,
                    },
                );
                self.tell_if_saved(conn);
                self.people_changed = true;
                let in_use: Vec<Uuid> = self.docs.keys().copied().collect();
                if let Err(e) = db::delete_unopened(&self.db, self.ctx.id, &in_use).await {
                    tracing::warn!(session = %self.ctx.id, "deleting unused documents: {e:#}");
                }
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
            Cmd::Received { conn } => {
                // What someone who can only view sends is dropped, so it is never confirmed.
                if self.conns.get(&conn).is_some_and(|c| c.can_edit) {
                    self.deliver(conn, Out::Text(RECEIVED.into()));
                    self.tell_if_saved(conn);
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
                        self.follow(replaced.documents, &replaced.renamed).await;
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
        if self
            .conns
            .get(&conn)
            .is_some_and(|c| c.names == Names::Paths)
        {
            return self.old_frame(conn, bytes).await;
        }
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
        let versions: HashMap<Uuid, &[u8]> = versions.into_iter().collect();
        let mut documents = Vec::new();
        // Going by what is here: a browser can name any number of others.
        for (id, _) in db::documents(&self.db, self.ctx.id).await? {
            let Some(theirs) = versions.get(&id) else {
                continue;
            };
            if !self.load(id).await? {
                continue;
            }
            db::document_opened(&self.db, id).await?;
            let theirs = StateVector::decode_v1(theirs)?;
            let doc = self.docs.get_mut(&id).expect("just loaded");
            doc.subscribers.insert(conn);
            let txn = doc.doc.transact();
            let ours = txn.state_vector().encode_v1();
            documents.push((id, ours, txn.encode_diff_v1(&theirs)));
        }
        let files = self.files(&Documents::new()).await?;
        self.send(conn, wire::connected(&files, &documents));
        for (id, _, _) in documents {
            self.show_cursors_to(conn, id);
        }
        Ok(())
    }

    /// The path of every document of the session, and which files were `renamed`
    /// just now, as the message that says so.
    async fn files(&self, renamed: &Documents) -> Result<String> {
        let documents: HashMap<Uuid, String> =
            HashMap::from_iter(db::documents(&self.db, self.ctx.id).await?);
        let moved: BTreeMap<&String, &String> = renamed
            .iter()
            .filter_map(|(from, document)| match document {
                Document::MovedTo(to) => Some((from, to)),
                Document::Dropped => None,
            })
            .collect();
        let files = serde_json::json!({ "type": "files", "documents": documents, "moved": moved });
        Ok(files.to_string())
    }

    /// Starts sending the browser what happens in a file.
    async fn open(&mut self, conn: ConnId, path: &str) -> Result<()> {
        let Some(id) = self.document_of(path).await? else {
            self.send(conn, wire::opened(path, None));
            return Ok(());
        };
        db::document_opened(&self.db, id).await?;
        let doc = self.docs.get_mut(&id).expect("just loaded");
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
            self.tell(conn, id, Kind::Awareness, &cursor);
        }
    }

    /// Unsent edits from a page that is going away. Its connection may have
    /// brought some of them already.
    async fn edits(&mut self, user: &User, bytes: &[u8]) -> Result<()> {
        let mut result = Ok(());
        for (id, update) in wire::decode_edits(bytes)? {
            let edited = match self.load(id).await {
                Ok(true) => self.edit(None, user.clone(), id, update).await,
                // Of a file that is gone, there is nobody left to tell.
                Ok(false) => Ok(()),
                Err(e) => Err(e),
            };
            // One that fails doesn't keep the others from being stored.
            result = result.and(edited);
        }
        result
    }

    async fn old_frame(&mut self, conn: ConnId, bytes: &[u8]) -> Result<()> {
        let frame = old_tabs::decode(bytes)?;
        let (path, payload) = (frame.path, frame.payload);
        if frame.kind == Kind::Open {
            return self.old_open(conn, path, payload).await;
        }
        let of_path = |(_, doc): &(&Uuid, &LiveDoc)| doc.path == path;
        let Some(id) = self.docs.iter().find(of_path).map(|(id, _)| *id) else {
            return Ok(());
        };
        match frame.kind {
            Kind::StateVector => self.old_sync(conn, id, payload),
            Kind::Update => match self.editor(conn, id) {
                Some(editor) => self.edit(Some(conn), editor, id, payload).await,
                None => Ok(()),
            },
            Kind::Awareness => self.show_cursor(conn, id, payload),
            // Only the server says where a file went.
            Kind::Open | Kind::Moved => Ok(()),
            Kind::Close => {
                self.let_go(conn, id);
                Ok(())
            }
        }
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

    /// `open` for an old tab. `held` is the id of
    /// the document its saved copy belongs to, if it has one.
    async fn old_open(&mut self, conn: ConnId, path: &str, held: &[u8]) -> Result<()> {
        // If the document it has was renamed meanwhile, point the browser to
        // it so its unsent edits follow the file.
        if let Ok(held) = Uuid::from_slice(held)
            && self.load(held).await?
            && let now = &self.docs[&held].path
            && now != path
        {
            let moved = old_tabs::encode(Kind::Moved, path, now.as_bytes());
            self.send(conn, moved);
            return Ok(());
        }
        let Some(id) = self.document_of(path).await? else {
            self.send(conn, old_tabs::encode(Kind::Close, path, &[]));
            return Ok(());
        };
        db::document_opened(&self.db, id).await?;
        let doc = self.docs.get_mut(&id).expect("just loaded");
        doc.subscribers.insert(conn);
        let hello = old_tabs::encode(Kind::Open, path, id.as_bytes());
        // Without a saved copy it has nothing to show until it gets the text,
        // so don't wait for it to ask.
        let text = held
            .is_empty()
            .then(|| old_tabs::encode(Kind::Update, path, &whole(&doc.doc)));
        self.send(conn, hello);
        if let Some(text) = text {
            self.send(conn, text);
        }
        self.show_cursors_to(conn, id);
        Ok(())
    }

    /// The document, if the browser has it open.
    fn opened(&mut self, conn: ConnId, id: Uuid) -> Option<&mut LiveDoc> {
        let doc = self.docs.get_mut(&id)?;
        doc.subscribers.contains(&conn).then_some(doc)
    }

    /// Sends the browser what it is missing, going by its state vector.
    fn old_sync(&mut self, conn: ConnId, id: Uuid, theirs: &[u8]) -> Result<()> {
        let Some(doc) = self.opened(conn, id) else {
            return Ok(());
        };
        let theirs = StateVector::decode_v1(theirs)?;
        let (diff, ours) = {
            let txn = doc.doc.transact();
            (txn.encode_diff_v1(&theirs), txn.state_vector().encode_v1())
        };
        self.tell(conn, id, Kind::Update, &diff);
        // And ask for what the browser has that we don't (offline edits).
        self.tell(conn, id, Kind::StateVector, &ours);
        Ok(())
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
        doc.saved.edited(Some(editor));
        // Before relaying, which can find the last browser gone: without an autosave
        // to come, the documents are freed then.
        let now = Instant::now();
        let first = self.autosave.map_or(now, |(_, first)| first);
        self.autosave = Some(((now + AUTOSAVE_QUIET).min(first + AUTOSAVE_MAX), first));
        self.relay(id, from, Kind::Update, edit);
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
        self.relay(id, Some(conn), Kind::Awareness, &cursor.update);
        if let Some(from) = self.conns.get_mut(&conn) {
            let (clients, latest) = from.awareness.entry(id).or_default();
            clients.insert(cursor.client, cursor.clock);
            *latest = cursor.update;
        }
        Ok(())
    }

    /// Makes sure the document is in memory. `false` if there is no such document.
    async fn load(&mut self, id: Uuid) -> Result<bool> {
        if self.docs.contains_key(&id) {
            return Ok(true);
        }
        let Some(stored) = db::load_document(&self.db, self.ctx.id, id).await? else {
            return Ok(false);
        };
        let doc = text::read(&stored.snapshot, &stored.updates)?;
        self.docs.insert(id, LiveDoc::new(stored.path, doc));
        Ok(true)
    }

    /// The document of a file, made if it has none yet, and in memory. None if
    /// there is no such text file.
    async fn document_of(&mut self, path: &str) -> Result<Option<Uuid>> {
        let (db, session) = (&self.db, self.ctx.id);
        if let Some(id) = db::document_at(db, session, path).await? {
            self.load(id).await?;
            return Ok(Some(id));
        }
        let open = db::open_commit(db, session).await?;
        let name = path.to_owned();
        let repo = &self.ctx.repo;
        let text = repo.run(move |r| open_commit::text_file(r, open, &name));
        let Some(text) = text.await? else {
            return Ok(None);
        };
        let doc = Doc::new();
        doc.get_or_insert_text(TEXT)
            .insert(&mut doc.transact_mut(), 0, &text);
        let id = db::create_document(db, session, path, &whole(&doc)).await?;
        self.docs.insert(id, LiveDoc::new(path.to_owned(), doc));
        Ok(Some(id))
    }

    /// Autosaves every edited document to the session's open commit.
    async fn flush(&mut self) -> Result<()> {
        if self.recovering {
            self.recover().await?;
        }
        let unsaved = self.docs.values().filter(|doc| !doc.is_saved());
        let texts: Vec<(String, String)> =
            unsaved.map(|doc| (doc.path.clone(), doc.text())).collect();
        if texts.is_empty() {
            self.autosave = None;
            return Ok(());
        }

        // Who git says made an open commit is only for people looking into it there.
        let edited = self.docs.values().filter_map(|doc| match &doc.saved {
            Saved::NotYet { since, editors } => Some((since, editors.first()?)),
            Saved::InGit => None,
        });
        let first = edited.min_by_key(|(since, _)| *since).map(|(_, by)| by);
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
                let mut changes = Vec::new();
                for (path, text) in texts {
                    let crlf = ops::read_file(r, open.id, &path)?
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
                Ok((open, ops::change_files(r, open, &changes, &author)?))
            })
            .await?;
        // Everything stored is in git with this; the snapshots alone are enough to resume.
        let typed = self.docs.iter().filter_map(|(id, doc)| {
            let Saved::NotYet { editors, .. } = &doc.saved else {
                return None;
            };
            Some(open_commit::Saved {
                id: *id,
                path: doc.path.clone(),
                snapshot: whole(&doc.doc),
                authors: editors.iter().map(|user| user.id.clone()).collect(),
            })
        });
        let typed = typed.collect();
        let (db, repo, session) = (&self.db, &self.ctx.repo, self.ctx.id);
        let now = open_commit::replace_typed(db, repo, session, open, saved, typed).await?;

        let is_by_someone = first.is_some();
        for doc in self.docs.values_mut() {
            doc.saved = Saved::InGit;
        }
        self.autosave = None;
        // What was typed can end a conflict, and the file follows main again.
        self.follow(now.documents, &now.renamed).await;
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
    async fn follow(&mut self, documents: Vec<Followed>, renamed: &Documents) {
        let is_listed = |followed: &Followed| match self.docs.get(&followed.id) {
            Some(doc) => followed.path.as_ref() != Some(&doc.path),
            None => followed.path.is_none(),
        };
        let has_new_list = !renamed.is_empty() || documents.iter().any(is_listed);
        for Followed { id, path, edit } in documents {
            let Some(doc) = self.docs.get_mut(&id) else {
                continue;
            };
            if let Some(edit) = edit {
                if !text::apply(&doc.doc, &edit).unwrap_or(false) {
                    tracing::error!(session = %self.ctx.id, %id, "a document isn't what is stored");
                    return self.start_over();
                }
                for conn in doc.subscribers.clone() {
                    self.tell(conn, id, Kind::Update, &edit);
                }
            }
            // Telling the last browser can find it gone, and then the documents are freed.
            let Some(doc) = self.docs.get(&id) else {
                continue;
            };
            match path {
                Some(now) if now == doc.path => {}
                // The browsers open it again under its new name.
                Some(now) => {
                    self.send_away(id, Kind::Moved, now.as_bytes());
                    if let Some(doc) = self.docs.get_mut(&id) {
                        doc.path = now;
                    }
                }
                None => {
                    self.send_away(id, Kind::Close, &[]);
                    self.docs.remove(&id);
                }
            }
        }
        if !has_new_list {
            return;
        }
        match self.files(renamed).await {
            Ok(files) => {
                let browsers = self.conns.iter().filter(|(_, c)| c.names == Names::Ids);
                for conn in browsers.map(|(id, _)| *id).collect::<Vec<_>>() {
                    self.deliver(conn, Out::Text(files.clone().into()));
                }
            }
            Err(e) => {
                tracing::error!(session = %self.ctx.id, "listing the files: {e:#}");
                self.start_over();
            }
        }
    }

    /// Tells old tabs why they can't go on with the document at this path, and
    /// lets go of them. Whoever knows it by its id goes on.
    fn send_away(&mut self, id: Uuid, why: Kind, payload: &[u8]) {
        let Some(doc) = self.docs.get(&id) else {
            return;
        };
        for conn in doc.subscribers.clone() {
            self.tell(conn, id, why, payload);
            let is_old = |c: &&mut Conn| c.names == Names::Paths;
            if let Some(c) = self.conns.get_mut(&conn).filter(is_old) {
                c.awareness.remove(&id);
                if let Some(doc) = self.docs.get_mut(&id) {
                    doc.subscribers.remove(&conn);
                }
            }
        }
    }

    fn announce_gone(&mut self, id: Uuid, from: ConnId, clients: HashMap<u64, u64>) {
        if clients.is_empty() {
            return;
        }
        let removal = wire::awareness_removal(clients.into_iter());
        self.relay(id, Some(from), Kind::Awareness, &removal);
    }

    /// Tells everyone who has the document open, except the browser it is from.
    fn relay(&mut self, id: Uuid, from: Option<ConnId>, kind: Kind, payload: &[u8]) {
        let Some(doc) = self.docs.get(&id) else {
            return;
        };
        for conn in doc.subscribers.clone() {
            if Some(conn) != from {
                self.tell(conn, id, kind, payload);
            }
        }
    }

    /// Tells a browser something about a document it has open.
    fn tell(&mut self, conn: ConnId, id: Uuid, kind: Kind, payload: &[u8]) {
        let (Some(doc), Some(c)) = (self.docs.get(&id), self.conns.get(&conn)) else {
            return;
        };
        let message = match (c.names, kind) {
            (Names::Paths, _) => old_tabs::encode(kind, &doc.path, payload),
            (Names::Ids, Kind::Update) => wire::edit(id, payload),
            (Names::Ids, Kind::Awareness) => wire::cursor(id, payload),
            // The list of files says the rest.
            (Names::Ids, _) => return,
        };
        self.send(conn, message);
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
        let mut doc = LiveDoc::new(String::new(), Doc::new());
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
            names: Names::Paths,
            out,
            awareness: HashMap::new(),
            looking_at: None,
        };
        session.conns.insert(1, conn);
        let id = Uuid::new_v4();
        let doc = text::read(&text::whole(&Doc::new()), &[]).unwrap();
        let mut doc = LiveDoc::new("main.typ".into(), doc);
        doc.subscribers.insert(1);
        session.docs.insert(id, doc);

        let newer = Doc::new();
        let edit = text::set_text(&newer, "New.").unwrap();
        (session, id, edit.unwrap())
    }

    #[tokio::test]
    async fn the_last_browser_can_go_while_it_is_told_of_a_new_text() {
        let (mut session, id, edit) = with_browser_gone();
        let edit = Some(edit);
        let path = Some("main.typ".into());
        let documents = vec![Followed { id, path, edit }];
        session.follow(documents, &Documents::new()).await;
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
