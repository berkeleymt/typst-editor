//! The session websocket as the editor page uses it: one Yjs document per
//! open file, kept in step with the server's.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use anyhow::{Result, bail};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest, http::HeaderValue},
};
use yrs::{
    Doc, GetString, ReadTxn, StateVector, Text, Transact, Update,
    updates::{decoder::Decode, encoder::Encode},
};

use super::{Person, SOON};

const OPEN: u8 = 0;
const STATE_VECTOR: u8 = 1;
const UPDATE: u8 = 2;
const AWARENESS: u8 = 3;
const CLOSE: u8 = 4;
const MOVED: u8 = 5;

pub struct Live {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    docs: HashMap<String, Doc>,
    doc_ids: HashMap<String, Vec<u8>>,
    /// Files the server has sent its copy of.
    synced: HashSet<String>,
    /// Files the server has asked for this browser's edits to, and been answered.
    answered: HashSet<String>,
    /// Files the server said are gone.
    pub closed: HashSet<String>,
    /// Files the server said were renamed, and to what.
    pub moved: HashMap<String, String>,
    /// Times the server said the file tree changed.
    pub tree_changes: usize,
    /// Heartbeats the server has answered.
    pub pongs: usize,
    /// Times the server said it has stored everything sent before `ask_received`.
    pub received: usize,
    /// Other things the server announced to the session, as JSON.
    pub notices: Vec<serde_json::Value>,
    people: serde_json::Value,
    /// Cursor updates received, by file.
    pub awareness: Vec<(String, Vec<u8>)>,
}

impl Live {
    pub async fn connect(person: &Person, session_path: &str) -> Result<Self> {
        Self::connect_from(person, session_path, person.app_url()).await
    }

    /// Connects claiming to be a page on `origin`.
    pub async fn connect_from(person: &Person, session_path: &str, origin: &str) -> Result<Self> {
        let url = format!(
            "{}{session_path}/ws",
            person.app_url().replace("http", "ws")
        );
        let mut request = url.into_client_request()?;
        request
            .headers_mut()
            .insert("Origin", HeaderValue::from_str(origin)?);
        request
            .headers_mut()
            .insert("Cookie", HeaderValue::from_str(&person.cookies())?);
        let (socket, _) = tokio_tungstenite::connect_async(request).await?;
        Ok(Self {
            socket,
            docs: HashMap::new(),
            doc_ids: HashMap::new(),
            synced: HashSet::new(),
            answered: HashSet::new(),
            closed: HashSet::new(),
            moved: HashMap::new(),
            tree_changes: 0,
            pongs: 0,
            received: 0,
            notices: Vec::new(),
            people: serde_json::Value::Null,
            awareness: Vec::new(),
        })
    }

    /// Opens a file and waits for the server's copy of it.
    pub async fn open(&mut self, path: &str) -> String {
        self.open_with(path, Doc::new()).await
    }

    /// Opens a file this browser already holds a copy of, such as one edited
    /// while offline; both sides send what the other is missing.
    pub async fn open_with(&mut self, path: &str, doc: Doc) -> String {
        self.reopen(path, doc, &[]).await;
        self.text(path)
    }

    /// Opens a file the way a browser with a saved copy does: naming the
    /// document the copy belongs to. Returns once the server has answered, by
    /// syncing the file or by saying it is gone (`closed`) or renamed (`moved`).
    pub async fn reopen(&mut self, path: &str, doc: Doc, doc_id: &[u8]) {
        self.docs.insert(path.to_owned(), doc);
        self.send(OPEN, path, doc_id).await;
        let answered = self
            .until(|live| {
                (live.synced.contains(path) && live.answered.contains(path))
                    || live.closed.contains(path)
                    || live.moved.contains_key(path)
            })
            .await;
        assert!(answered, "the server never answered for {path}");
    }

    /// Which document on the server each open file is a copy of. A browser
    /// throws its saved copy away when this changes.
    pub fn doc_id(&self, path: &str) -> Option<&[u8]> {
        self.doc_ids.get(path).map(Vec::as_slice)
    }

    /// A cursor just after the first `needle` in the file, held the way the
    /// editor holds one: relative to the text around it.
    pub fn cursor_after(&self, path: &str, needle: &str) -> yrs::StickyIndex {
        let at = self.text(path).find(needle).expect("the text is there") + needle.len();
        let doc = &self.docs[path];
        let text = doc.get_or_insert_text("content");
        yrs::IndexedSequence::sticky_index(
            &text,
            &doc.transact_mut(),
            at as u32,
            yrs::Assoc::Before,
        )
        .expect("a position in the text")
    }

    /// Where that cursor is now.
    pub fn resolve(&self, path: &str, cursor: &yrs::StickyIndex) -> u32 {
        let doc = &self.docs[path];
        cursor
            .get_offset(&doc.transact())
            .expect("the cursor's text still exists")
            .index
    }

    /// Hands over this browser's copy of a file, for reconnecting with it.
    pub fn take(&mut self, path: &str) -> Doc {
        self.docs.remove(path).expect("an open file")
    }

    /// Loses the connection and edits the browser's copy of a file while offline.
    /// Gives the document the copy belongs to, and the copy.
    pub fn leave_and_edit(
        mut self,
        path: &str,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) -> (Vec<u8>, Doc) {
        let doc_id = self.doc_id(path).expect("an open file").to_vec();
        let mut doc = self.take(path);
        self::edit(&mut doc, edit);
        (doc_id, doc)
    }

    pub fn text(&self, path: &str) -> String {
        let doc = &self.docs[path];
        doc.get_or_insert_text("content")
            .get_string(&doc.transact())
    }

    pub async fn insert(&mut self, path: &str, at: u32, text: &str) {
        let update = self.edit_unsent(path, |t, txn| t.insert(txn, at, text));
        self.send(UPDATE, path, &update).await;
    }

    pub async fn remove(&mut self, path: &str, at: u32, len: u32) {
        let update = self.edit_unsent(path, |t, txn| t.remove_range(txn, at, len));
        self.send(UPDATE, path, &update).await;
    }

    /// Types at the end of the file.
    pub async fn append(&mut self, path: &str, text: &str) {
        let at = self.text(path).encode_utf16().count() as u32;
        self.insert(path, at, text).await;
    }

    /// Edits this browser's copy without telling the server, as when offline.
    /// Returns the update a connected browser would have sent.
    pub fn edit_unsent(
        &mut self,
        path: &str,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) -> Vec<u8> {
        self::edit(self.docs.get_mut(path).expect("an open file"), edit)
    }

    pub async fn send_update(&mut self, path: &str, update: &[u8]) {
        self.send(UPDATE, path, update).await;
    }

    pub async fn send_awareness(&mut self, path: &str, update: &[u8]) {
        self.send(AWARENESS, path, update).await;
    }

    async fn send(&mut self, kind: u8, path: &str, payload: &[u8]) {
        let mut frame = vec![kind];
        write_varuint(&mut frame, path.len() as u64);
        frame.extend_from_slice(path.as_bytes());
        frame.extend_from_slice(payload);
        self.socket
            .send(Message::Binary(frame.into()))
            .await
            .unwrap();
    }

    async fn send_text(&mut self, text: &str) {
        self.socket.send(Message::Text(text.into())).await.unwrap();
    }

    /// Waits until this browser's copy of `path` reads `expected`.
    #[track_caller]
    pub fn shows<'a>(
        &'a mut self,
        path: &'a str,
        expected: &'a str,
    ) -> impl Future<Output = ()> + 'a {
        let caller = std::panic::Location::caller();
        async move {
            let reached = self.until(|live| live.text(path) == expected).await;
            assert!(
                reached,
                "{caller}: {path} never read {expected:?}; it reads {:?}",
                self.text(path)
            );
        }
    }

    /// Handles what the server sends until `done` holds; false if it never does.
    pub async fn until(&mut self, done: impl Fn(&Self) -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + SOON;
        while !done(self) {
            match tokio::time::timeout_at(deadline, self.socket.next()).await {
                Ok(Some(Ok(message))) => self.receive(message).await.unwrap(),
                Ok(Some(Err(_)) | None) | Err(_) => return false,
            }
        }
        true
    }

    /// Handles what the server sends for a while, for checking that something does not arrive.
    pub async fn listen(&mut self, how_long: Duration) {
        let deadline = tokio::time::Instant::now() + how_long;
        while let Ok(Some(Ok(message))) =
            tokio::time::timeout_at(deadline, self.socket.next()).await
        {
            self.receive(message).await.unwrap();
        }
    }

    async fn receive(&mut self, message: Message) -> Result<()> {
        let bytes = match message {
            Message::Text(text) => {
                if text.as_str() == "pong" {
                    self.pongs += 1;
                    return Ok(());
                }
                if text.as_str() == "received" {
                    self.received += 1;
                    return Ok(());
                }
                let notice: serde_json::Value = serde_json::from_str(text.as_str())?;
                if notice["type"] == "tree" {
                    self.tree_changes += 1;
                } else if notice["type"] == "people" {
                    self.people = notice["people"].clone();
                } else {
                    self.notices.push(notice);
                }
                return Ok(());
            }
            Message::Binary(bytes) => bytes,
            _ => return Ok(()),
        };
        let (&kind, rest) = bytes.split_first().expect("a frame");
        let (len, rest) = read_varuint(rest);
        let (path, payload) = rest.split_at(len as usize);
        let path = std::str::from_utf8(path)?.to_owned();
        match kind {
            // The server holds the file; ask for all of it beyond what we have.
            OPEN => {
                self.doc_ids.insert(path.clone(), payload.to_vec());
                let ours = self.docs[&path].transact().state_vector().encode_v1();
                self.send(STATE_VECTOR, &path, &ours).await;
            }
            STATE_VECTOR => {
                let theirs = StateVector::decode_v1(payload)?;
                let missing = self.docs[&path].transact().encode_diff_v1(&theirs);
                self.send(UPDATE, &path, &missing).await;
                self.answered.insert(path);
            }
            UPDATE => {
                if let Some(doc) = self.docs.get(&path) {
                    doc.transact_mut()
                        .apply_update(Update::decode_v1(payload)?)?;
                    self.synced.insert(path);
                }
            }
            AWARENESS => self.awareness.push((path, payload.to_vec())),
            CLOSE => {
                self.closed.insert(path);
            }
            MOVED => {
                self.moved
                    .insert(path, String::from_utf8(payload.to_vec())?);
            }
            other => bail!("unknown frame kind {other}"),
        }
        Ok(())
    }

    /// The heartbeat a browser sends every few seconds.
    pub async fn ping(&mut self) {
        self.send_text("ping").await;
    }

    /// Says which file this browser shows.
    pub async fn look_at(&mut self, path: Option<&str>) {
        let message = serde_json::json!({ "type": "looking", "path": path });
        self.send_text(&message.to_string()).await;
    }

    /// Who is here as the server last said: ids with the files they have open.
    pub fn here(&self) -> Vec<(String, Vec<String>)> {
        let people = self.people.as_array().cloned().unwrap_or_default();
        people
            .iter()
            .map(|p| {
                let paths = serde_json::from_value(p["paths"].clone()).unwrap();
                (p["id"].as_str().unwrap().to_owned(), paths)
            })
            .collect()
    }

    /// Asks to hear once every edit sent so far is stored.
    pub async fn ask_received(&mut self) {
        self.send_text("received?").await;
    }

    /// Drops the connection without a goodbye, as a lost network does.
    pub fn vanish(self) {}

    /// Waits for the server to end the connection; false if it stays up.
    pub async fn ended(&mut self) -> bool {
        let deadline = tokio::time::Instant::now() + SOON;
        loop {
            match tokio::time::timeout_at(deadline, self.socket.next()).await {
                Ok(Some(Ok(Message::Close(_))) | Some(Err(_)) | None) => return true,
                Ok(Some(Ok(message))) => self.receive(message).await.unwrap(),
                Err(_) => return false,
            }
        }
    }
}

pub fn write_varuint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

pub fn read_varuint(bytes: &[u8]) -> (u64, &[u8]) {
    let mut value = 0;
    for (i, byte) in bytes.iter().enumerate() {
        value |= u64::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            return (value, &bytes[i + 1..]);
        }
    }
    panic!("a truncated integer");
}

/// A y-protocols awareness update: `client` is at `clock` with `state` (JSON).
pub fn awareness(client: u64, clock: u64, state: &str) -> Vec<u8> {
    let mut out = Vec::new();
    write_varuint(&mut out, 1);
    write_varuint(&mut out, client);
    write_varuint(&mut out, clock);
    write_varuint(&mut out, state.len() as u64);
    out.extend_from_slice(state.as_bytes());
    out
}

/// Edits a browser's copy of a file; returns the update it would send.
pub fn edit(doc: &mut Doc, edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut)) -> Vec<u8> {
    let before = doc.transact().state_vector();
    let text = doc.get_or_insert_text("content");
    let mut txn = doc.transact_mut();
    edit(&text, &mut txn);
    txn.encode_diff_v1(&before)
}
