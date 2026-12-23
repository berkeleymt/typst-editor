//! A browser tab that knows documents by their ids: what it has open outlives
//! its connection, and connecting again makes both sides equal.

use std::collections::HashMap;

use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest, http::HeaderValue},
};
use uuid::Uuid;
use yrs::{
    Doc, GetString, ReadTxn, StateVector, Text, Transact, Update,
    updates::{decoder::Decode, encoder::Encode},
};

use super::{
    Person, SOON, Session,
    live::{read_varuint, write_varuint},
};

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
    /// The server's list of files: every document's path.
    pub files: HashMap<Uuid, String>,
    /// Renames the server named, in order.
    pub moved: Vec<(String, String)>,
    /// The answer to the last `open`.
    opened: Option<Option<Uuid>>,
    pub cursors: Vec<(Uuid, Vec<u8>)>,
}

impl Browser {
    pub async fn start(person: &Person, session: &Session<'_>, id: &str) -> Self {
        let mut browser = Self {
            url: session.path.clone(),
            person: id.to_owned(),
            cookies: person.cookies(),
            origin: person.app_url().to_owned(),
            socket: None,
            open: HashMap::new(),
            files: HashMap::new(),
            moved: Vec::new(),
            opened: None,
            cursors: Vec::new(),
        };
        browser.connect().await.unwrap();
        browser
    }

    /// Connects, again if it was before, and sends what the server lacks.
    pub async fn connect(&mut self) -> Result<()> {
        let url = format!(
            "{}{}/live?person={}",
            self.origin.replace("http", "ws"),
            self.url,
            self.person
        );
        let mut request = url.into_client_request()?;
        let headers = request.headers_mut();
        headers.insert("Origin", HeaderValue::from_str(&self.origin)?);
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
        self.files.clear();
        self.send(message).await;
        assert!(
            self.until(|b| !b.files.is_empty() || b.open.is_empty())
                .await
        );
        Ok(())
    }

    pub fn disconnect(&mut self) {
        self.socket = None;
    }

    /// Opens a file, and gives its document's id if there is such a text file.
    pub async fn open(&mut self, path: &str) -> Option<Uuid> {
        self.opened = None;
        let mut message = vec![OPEN];
        write_bytes(&mut message, path.as_bytes());
        self.send(message).await;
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
        let document = self.open.get_mut(&id).unwrap();
        document.unsent += 1;
        let update = super::live::edit(&mut document.doc, edit);
        if self.socket.is_some() {
            self.send_edit(id, 1, &update).await;
        }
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
        let deadline = tokio::time::Instant::now() + SOON;
        while !done(self) {
            let Some(socket) = self.socket.as_mut() else {
                return false;
            };
            match tokio::time::timeout_at(deadline, socket.next()).await {
                Ok(Some(Ok(message))) => self.receive(message).await,
                Ok(_) => self.socket = None,
                Err(_) => return false,
            }
        }
        true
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

    fn list(&mut self, files: &serde_json::Value) {
        self.files = serde_json::from_value(files["documents"].clone()).unwrap();
        let moved: HashMap<String, String> =
            serde_json::from_value(files["moved"].clone()).unwrap();
        self.moved.extend(moved);
    }

    async fn receive(&mut self, message: Message) {
        let bytes = match message {
            Message::Text(text) => {
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                if value["type"] == "files" {
                    self.list(&value);
                }
                return;
            }
            Message::Binary(bytes) => bytes,
            _ => return,
        };
        match bytes[0] {
            CONNECT => {
                let (files, mut rest) = read_bytes(&bytes[1..]);
                self.list(&serde_json::from_slice(files).unwrap());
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
                let (_, rest) = read_bytes(&bytes[1..]);
                if rest.is_empty() {
                    self.opened = Some(None);
                    return;
                }
                let id = Uuid::from_slice(&rest[..16]).unwrap();
                let document = self.open.entry(id).or_insert_with(|| Document {
                    doc: Doc::new(),
                    unsent: 0,
                    confirmed: StateVector::default(),
                });
                apply(&document.doc, &rest[16..]);
                document.confirmed = document.doc.transact().state_vector();
                self.opened = Some(Some(id));
            }
            kind => {
                let id = Uuid::from_slice(&bytes[1..17]).unwrap();
                let rest = &bytes[17..];
                match kind {
                    EDIT => apply(&self.open[&id].doc, rest),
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
