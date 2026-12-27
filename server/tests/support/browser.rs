//! A browser tab that knows documents by their ids: what it has open outlives
//! its connection, and connecting again makes both sides equal.

use std::{collections::HashMap, time::Duration};

use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use tokio::{net::TcpStream, time::Instant};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest, http::HeaderValue},
};
use uuid::Uuid;
use yrs::{
    Doc, GetString, ReadTxn, StateVector, Text, Transact, Update,
    updates::{decoder::Decode, encoder::Encode},
};

use super::{Person, SOON, Session};

const CONNECT: u8 = 0;
const OPEN: u8 = 1;
const EDIT: u8 = 2;
const CURSOR: u8 = 3;
const STORED: u8 = 5;

pub struct Document {
    pub doc: Doc,
    /// Edits made here that the server hasn't said it stored.
    pub unsent: u64,
    /// What the server is known to have.
    confirmed: StateVector,
}

pub struct Browser {
    url: String,
    person: String,
    cookies: String,
    origin: String,
    socket: Option<WebSocketStream<MaybeTlsStream<TcpStream>>>,
    pub open: HashMap<Uuid, Document>,
    /// The path of every file, as last read.
    pub files: HashMap<Uuid, String>,
    is_connected: bool,
    /// The files whose paths changed between two reads, in order.
    pub moved: Vec<(String, String)>,
    /// The answer to the last `open`.
    opened: Option<Option<Uuid>>,
    pub cursors: Vec<(Uuid, Vec<u8>)>,
    /// Times the server said the file tree changed.
    pub tree_changes: usize,
    /// Heartbeats the server has answered.
    pub pongs: usize,
    /// Other things the server announced to the session, as JSON.
    pub notices: Vec<serde_json::Value>,
    people: serde_json::Value,
}

impl Browser {
    pub async fn start(person: &Person, session: &Session<'_>) -> Self {
        let mut browser = Self::new(person, &session.path);
        browser.connect().await.unwrap();
        browser
    }

    /// One that isn't connected yet.
    pub fn new(person: &Person, session_path: &str) -> Self {
        Self {
            url: session_path.to_owned(),
            person: person.id.clone(),
            cookies: person.cookies(),
            origin: person.app_url().to_owned(),
            socket: None,
            open: HashMap::new(),
            files: HashMap::new(),
            is_connected: false,
            moved: Vec::new(),
            opened: None,
            cursors: Vec::new(),
            tree_changes: 0,
            pongs: 0,
            notices: Vec::new(),
            people: serde_json::Value::Null,
        }
    }

    /// Connects, again if it was before, and sends what the server lacks.
    pub async fn connect(&mut self) -> Result<()> {
        self.connect_from(&self.origin.clone()).await
    }

    /// Connects claiming to be a page on `origin`.
    pub async fn connect_from(&mut self, origin: &str) -> Result<()> {
        let url = format!("{}{}/live", self.origin.replace("http", "ws"), self.url);
        let url = reqwest::Url::parse_with_params(
            &url,
            [("person", self.person.as_str()), ("build", "")],
        )?;
        let mut request = url.as_str().into_client_request()?;
        let headers = request.headers_mut();
        headers.insert("Origin", HeaderValue::from_str(origin)?);
        headers.insert("Cookie", HeaderValue::from_str(&self.cookies)?);
        self.socket = Some(tokio_tungstenite::connect_async(request).await?.0);
        let mut message = vec![CONNECT];
        for (id, document) in &self.open {
            message.extend_from_slice(id.as_bytes());
            write_bytes(
                &mut message,
                &document.doc.transact().state_vector().encode_v1(),
            );
        }
        self.is_connected = false;
        self.send(message).await;
        assert!(self.until(|b| b.is_connected || b.open.is_empty()).await);
        self.read_files().await;
        Ok(())
    }

    pub fn disconnect(&mut self) {
        self.socket = None;
    }

    /// Opens a file, and gives its document's id if there is such a text file.
    pub async fn open(&mut self, path: &str) -> Option<Uuid> {
        self.read_files().await;
        let (&id, _) = self.files.iter().find(|(_, at)| *at == path)?;
        self.opened = None;
        self.send([&[OPEN], &id.as_bytes()[..]].concat()).await;
        assert!(self.until(|b| b.opened.is_some()).await, "no answer");
        self.opened.unwrap()
    }

    pub fn text(&self, id: Uuid) -> String {
        let doc = &self.open[&id].doc;
        doc.get_or_insert_text("content")
            .get_string(&doc.transact())
    }

    /// Edits the text, and sends that if connected.
    pub async fn edit(
        &mut self,
        id: Uuid,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) {
        let update = self.edit_unsent(id, edit);
        if self.socket.is_some() {
            self.send_edit(id, 1, &update).await;
        }
    }

    /// Edits the text without sending that. Returns what would be sent.
    pub fn edit_unsent(
        &mut self,
        id: Uuid,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) -> Vec<u8> {
        let document = self.open.get_mut(&id).unwrap();
        document.unsent += 1;
        self::edit(&mut document.doc, edit)
    }

    pub async fn append(&mut self, id: Uuid, text: &str) {
        self.edit(id, |t, txn| t.push(txn, text)).await;
    }

    pub async fn send_edit(&mut self, id: Uuid, count: u64, update: &[u8]) {
        let mut message = [&[EDIT], &id.as_bytes()[..]].concat();
        write_varuint(&mut message, count);
        message.extend_from_slice(update);
        self.send(message).await;
    }

    pub async fn send_cursor(&mut self, id: Uuid, update: &[u8]) {
        self.send([&[CURSOR], &id.as_bytes()[..], update].concat())
            .await;
    }

    /// What the page sends as it goes away: everything not confirmed.
    pub async fn leave_page(&self, person: &Person) -> StatusCode {
        let mut body = Vec::new();
        for (id, document) in self.open.iter().filter(|(_, d)| d.unsent > 0) {
            let update = document.doc.transact().encode_diff_v1(&document.confirmed);
            body.extend_from_slice(id.as_bytes());
            write_bytes(&mut body, &update);
        }
        let url = format!("{}/edits?person={}", self.url, self.person);
        let body = Some(super::Body::Bytes(body));
        person.send(reqwest::Method::POST, &url, body).await.status
    }

    async fn send(&mut self, message: Vec<u8>) {
        let socket = self.socket.as_mut().expect("connected");
        // The server may have hung up; the next read says so.
        let _ = socket.send(Message::Binary(message.into())).await;
    }

    /// Handles what the server sends until `done` holds; false if it never does.
    pub async fn until(&mut self, done: impl Fn(&Self) -> bool) -> bool {
        let deadline = Instant::now() + SOON;
        while !done(self) {
            if !self.step(deadline).await {
                return false;
            }
        }
        true
    }

    /// Handles the next thing the server sends. False if nothing comes until
    /// `deadline` or the connection is gone.
    pub async fn step(&mut self, deadline: Instant) -> bool {
        let Some(socket) = self.socket.as_mut() else {
            return false;
        };
        match tokio::time::timeout_at(deadline, socket.next()).await {
            Ok(Some(Ok(message))) => self.receive(message).await,
            Ok(_) => self.socket = None,
            Err(_) => return false,
        }
        true
    }

    /// Handles what the server sends for a while, for checking that something does not arrive.
    pub async fn listen(&mut self, how_long: Duration) {
        let deadline = Instant::now() + how_long;
        while self.step(deadline).await {}
    }

    async fn send_text(&mut self, text: &str) {
        let socket = self.socket.as_mut().expect("connected");
        socket.send(Message::Text(text.into())).await.unwrap();
    }

    /// The heartbeat a browser sends every few seconds.
    pub async fn ping(&mut self) {
        self.send_text("ping").await;
    }

    /// Says which file this browser shows.
    pub async fn look_at(&mut self, path: Option<&str>) {
        self.read_files().await;
        let file = path.and_then(|path| self.files.iter().find(|(_, at)| *at == path));
        let file = file.map(|(id, _)| id);
        let message = serde_json::json!({ "type": "looking", "file": file });
        self.send_text(&message.to_string()).await;
    }

    /// Who is here as the server last said: ids with the files they have open.
    pub fn here(&self) -> Vec<(String, Vec<String>)> {
        let people = self.people.as_array().cloned().unwrap_or_default();
        people
            .iter()
            .map(|p| {
                let files: Vec<Uuid> = serde_json::from_value(p["files"].clone()).unwrap();
                let mut paths: Vec<_> = files.iter().map(|id| self.files[id].clone()).collect();
                paths.sort();
                (p["id"].as_str().unwrap().to_owned(), paths)
            })
            .collect()
    }

    pub async fn shows(&mut self, id: Uuid, expected: &str) {
        let shown = self.until(|b| b.text(id) == expected).await;
        assert!(shown, "expected {expected:?}, not {:?}", self.text(id));
    }

    pub async fn all_stored(&mut self) {
        assert!(self.until(|b| b.open.values().all(|d| d.unsent == 0)).await);
    }

    /// The server cuts this browser off.
    pub async fn cut_off(&mut self) -> bool {
        self.until(|b| b.socket.is_none()).await
    }

    async fn read_files(&mut self) {
        let url = format!("{}{}", self.origin, self.url);
        let request = reqwest::Client::new().get(url);
        let answer = request.header("Cookie", &self.cookies).send().await;
        let view: serde_json::Value = answer.unwrap().json().await.unwrap();
        // The session may be over.
        let Some(files) = view["files"].as_array() else {
            return;
        };
        let files = files.iter().map(|file| {
            let id = file["id"].as_str().unwrap().parse().unwrap();
            (id, file["path"].as_str().unwrap().to_owned())
        });
        let files: HashMap<Uuid, String> = files.collect();
        for (id, from) in &self.files {
            if let Some(to) = files.get(id).filter(|to| *to != from) {
                self.moved.push((from.clone(), to.clone()));
            }
        }
        self.files = files;
    }

    async fn receive(&mut self, message: Message) {
        match message {
            Message::Text(text) if text.as_str() == "pong" => self.pongs += 1,
            Message::Text(text) => self.hear(serde_json::from_str(&text).unwrap()).await,
            Message::Binary(bytes) => self.receive_bytes(&bytes).await,
            _ => {}
        }
    }

    /// Handles what the server tells the whole session.
    async fn hear(&mut self, value: serde_json::Value) {
        match value["type"].as_str() {
            Some("tree") => {
                self.tree_changes += 1;
                self.read_files().await;
            }
            Some("people") => self.people = value["people"].clone(),
            _ => self.notices.push(value),
        }
    }

    /// Handles what the server says of documents.
    async fn receive_bytes(&mut self, bytes: &[u8]) {
        match bytes[0] {
            CONNECT => {
                self.is_connected = true;
                let mut rest = &bytes[1..];
                while !rest.is_empty() {
                    let id = Uuid::from_slice(&rest[..16]).unwrap();
                    let (version, after) = read_bytes(&rest[16..]);
                    let (missing, after) = read_bytes(after);
                    rest = after;
                    let document = self.open.get_mut(&id).unwrap();
                    apply(&document.doc, missing);
                    let theirs = StateVector::decode_v1(version).unwrap();
                    let update = document.doc.transact().encode_diff_v1(&theirs);
                    document.confirmed = theirs;
                    let unsent = document.unsent;
                    if unsent > 0 {
                        self.send_edit(id, unsent, &update).await;
                    }
                }
            }
            OPEN => {
                let (id, rest) = (Uuid::from_slice(&bytes[1..17]).unwrap(), &bytes[17..]);
                if rest.is_empty() {
                    self.opened = Some(None);
                    return;
                }
                let document = self.open.entry(id).or_insert_with(|| Document {
                    doc: Doc::new(),
                    unsent: 0,
                    confirmed: StateVector::default(),
                });
                apply(&document.doc, rest);
                document.confirmed = document.doc.transact().state_vector();
                self.opened = Some(Some(id));
            }
            kind => {
                let id = Uuid::from_slice(&bytes[1..17]).unwrap();
                let rest = &bytes[17..];
                match kind {
                    EDIT => {
                        if let Some(document) = self.open.get(&id) {
                            apply(&document.doc, rest);
                        }
                    }
                    CURSOR => self.cursors.push((id, rest.to_vec())),
                    STORED => self.open.get_mut(&id).unwrap().unsent -= read_varuint(rest).0,
                    other => panic!("unknown message kind {other}"),
                }
            }
        }
    }
}

fn apply(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
}

fn write_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    write_varuint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn read_bytes(bytes: &[u8]) -> (&[u8], &[u8]) {
    let (len, rest) = read_varuint(bytes);
    rest.split_at(len as usize)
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
