//! The session websocket's binary messages, `[kind u8][fields]`. They name a
//! document by its id (16 bytes). Integers, strings and byte arrays use lib0's
//! encoding, like the Yjs payloads they carry.
//!
//! Lists of files are JSON text: see `Session::files`.

use anyhow::{Result, anyhow, bail};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Browser: the version of each document it has open, as `[id][state vector]`s.
/// Server: the list of files, then for each of those that are still there
/// `[id][its own version][what the browser lacks]`.
const CONNECT: u8 = 0;
/// Browser: a path. Server: the path, then the document's id and all of it, or
/// nothing if that is no text file.
const OPEN: u8 = 1;
/// `[id][update]`; from a browser `[id][how many edits it holds][update]`.
const EDIT: u8 = 2;
/// `[id][awareness update]`.
const CURSOR: u8 = 3;
/// Browser: the id of a document it stops following.
const LEAVE: u8 = 4;
/// Server: `[id][how many edits]` of this browser that are stored now.
const STORED: u8 = 5;

/// What a browser says.
#[derive(Debug, PartialEq, Eq)]
pub enum FromBrowser<'a> {
    Connect(Vec<(Uuid, &'a [u8])>),
    Open(&'a str),
    Edit {
        id: Uuid,
        count: u64,
        update: &'a [u8],
    },
    Cursor {
        id: Uuid,
        update: &'a [u8],
    },
    Leave(Uuid),
}

pub fn decode(bytes: &[u8]) -> Result<FromBrowser<'_>> {
    let (&kind, rest) = bytes
        .split_first()
        .ok_or_else(|| anyhow!("empty message"))?;
    let mut reader = Reader(rest);
    Ok(match kind {
        CONNECT => FromBrowser::Connect(reader.by_document()?),
        OPEN => FromBrowser::Open(reader.string()?),
        EDIT => FromBrowser::Edit {
            id: reader.id()?,
            count: reader.varuint()?,
            update: reader.0,
        },
        CURSOR => FromBrowser::Cursor {
            id: reader.id()?,
            update: reader.0,
        },
        LEAVE => FromBrowser::Leave(reader.id()?),
        other => bail!("unknown message kind {other}"),
    })
}

/// Unsent edits in a request of their own, `[id][update]` for each document.
pub fn decode_edits(bytes: &[u8]) -> Result<Vec<(Uuid, &[u8])>> {
    Reader(bytes).by_document()
}

/// The answer to `Connect`. `documents` are `(id, version, what is missing)`.
pub fn connected(files: &str, documents: &[(Uuid, Vec<u8>, Vec<u8>)]) -> Vec<u8> {
    let mut out = vec![CONNECT];
    write_string(&mut out, files);
    for (id, version, missing) in documents {
        out.extend_from_slice(id.as_bytes());
        write_bytes(&mut out, version);
        write_bytes(&mut out, missing);
    }
    out
}

pub fn opened(path: &str, document: Option<(Uuid, &[u8])>) -> Vec<u8> {
    let mut out = vec![OPEN];
    write_string(&mut out, path);
    if let Some((id, text)) = document {
        out.extend_from_slice(id.as_bytes());
        out.extend_from_slice(text);
    }
    out
}

pub fn edit(id: Uuid, update: &[u8]) -> Vec<u8> {
    [&[EDIT], &id.as_bytes()[..], update].concat()
}

pub fn cursor(id: Uuid, update: &[u8]) -> Vec<u8> {
    [&[CURSOR], &id.as_bytes()[..], update].concat()
}

pub fn stored(id: Uuid, count: u64) -> Vec<u8> {
    let mut out = [&[STORED], &id.as_bytes()[..]].concat();
    write_varuint(&mut out, count);
    out
}

pub struct Reader<'a>(pub &'a [u8]);

impl<'a> Reader<'a> {
    pub fn varuint(&mut self) -> Result<u64> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = self
                .0
                .split_first()
                .ok_or_else(|| anyhow!("truncated integer"))?;
            self.0 = rest;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        bail!("integer too long")
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let (taken, rest) = self
            .0
            .split_at_checked(len)
            .ok_or_else(|| anyhow!("truncated message"))?;
        self.0 = rest;
        Ok(taken)
    }

    pub fn bytes(&mut self) -> Result<&'a [u8]> {
        let len = usize::try_from(self.varuint()?)?;
        self.take(len)
    }

    pub fn string(&mut self) -> Result<&'a str> {
        Ok(std::str::from_utf8(self.bytes()?)?)
    }

    fn id(&mut self) -> Result<Uuid> {
        Ok(Uuid::from_slice(self.take(16)?)?)
    }

    /// The rest, as `[id][bytes]` for each document.
    fn by_document(&mut self) -> Result<Vec<(Uuid, &'a [u8])>> {
        let mut all = Vec::new();
        while !self.0.is_empty() {
            all.push((self.id()?, self.bytes()?));
        }
        Ok(all)
    }
}

fn write_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    write_varuint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

pub fn write_varuint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

pub fn write_string(out: &mut Vec<u8>, s: &str) {
    write_varuint(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

/// The `(client id, clock)` of each entry in an awareness update.
#[cfg(test)]
pub fn awareness_clients(update: &[u8]) -> Result<Vec<(u64, u64)>> {
    let mut reader = Reader(update);
    let count = reader.varuint()?;
    let mut clients = Vec::new();
    for _ in 0..count {
        let id = reader.varuint()?;
        let clock = reader.varuint()?;
        reader.string()?;
        clients.push((id, clock));
    }
    Ok(clients)
}

/// One browser's cursor, as shown to everyone else.
pub struct Cursor {
    pub client: u64,
    pub clock: u64,
    pub update: Vec<u8>,
}

/// The cursor in an awareness update, under `name` whatever name the browser
/// sent. None unless it holds exactly one: browsers announce only their own,
/// and a longer update is their guess at who else has gone.
pub fn cursor_as(update: &[u8], name: &str) -> Result<Option<Cursor>> {
    let mut reader = Reader(update);
    if reader.varuint()? != 1 {
        return Ok(None);
    }
    let (client, clock) = (reader.varuint()?, reader.varuint()?);
    let mut state: Value = serde_json::from_str(reader.string()?)?;
    match &mut state {
        Value::Null => {}
        Value::Object(fields) => {
            // Without a user, or with one that is no object, it starts empty.
            let mut user = match fields.remove("user") {
                Some(Value::Object(user)) => user,
                _ => Map::new(),
            };
            user.insert("name".into(), name.into());
            fields.insert("user".into(), user.into());
        }
        _ => bail!("an awareness state must be an object"),
    }
    let mut update = Vec::new();
    write_varuint(&mut update, 1);
    write_varuint(&mut update, client);
    write_varuint(&mut update, clock);
    write_string(&mut update, &state.to_string());
    Ok(Some(Cursor {
        client,
        clock,
        update,
    }))
}

/// An awareness update that removes these clients, as y-protocols does when
/// one goes away: a newer clock with the state `null`.
pub fn awareness_removal(clients: impl ExactSizeIterator<Item = (u64, u64)>) -> Vec<u8> {
    let mut out = Vec::new();
    write_varuint(&mut out, clients.len() as u64);
    for (id, clock) in clients {
        write_varuint(&mut out, id);
        write_varuint(&mut out, clock + 1);
        write_string(&mut out, "null");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cut_off_message_is_refused() {
        let id = Uuid::from_u128(7);
        let mut bytes = [&[EDIT], &id.as_bytes()[..]].concat();
        assert!(decode(&bytes).is_err());
        write_varuint(&mut bytes, 3);
        bytes.extend([1, 2]);
        let update = &[1, 2][..];
        let count = 3;
        assert_eq!(
            decode(&bytes).unwrap(),
            FromBrowser::Edit { id, count, update }
        );
        assert!(decode(&[]).is_err());
        assert!(decode(&[9, 0]).is_err());
        assert!(decode(&[OPEN, 5, b'a']).is_err());
        assert!(decode_edits(&[&id.as_bytes()[..], &[4, 1]].concat()).is_err());
    }

    #[test]
    fn varuints_match_lib0() {
        for (value, bytes) in [
            (0u64, vec![0]),
            (127, vec![127]),
            (128, vec![0x80, 1]),
            (300, vec![0xac, 2]),
        ] {
            let mut out = Vec::new();
            write_varuint(&mut out, value);
            assert_eq!(out, bytes);
            assert_eq!(Reader(&bytes).varuint().unwrap(), value);
        }
    }

    #[test]
    fn a_cursor_is_shown_under_the_given_name() {
        let update = |states: &[&str]| {
            let mut out = Vec::new();
            write_varuint(&mut out, states.len() as u64);
            for (id, state) in states.iter().enumerate() {
                write_varuint(&mut out, id as u64);
                write_varuint(&mut out, 1);
                write_string(&mut out, state);
            }
            out
        };
        for (sent, shown) in [
            (
                r#"{"cursor":5,"user":{"color":"red","name":"Oliver"}}"#,
                r#"{"cursor":5,"user":{"color":"red","name":"Vera"}}"#,
            ),
            (r#"{"user":"Oliver"}"#, r#"{"user":{"name":"Vera"}}"#),
            ("{}", r#"{"user":{"name":"Vera"}}"#),
            ("null", "null"),
        ] {
            let cursor = cursor_as(&update(&[sent]), "Vera").unwrap().unwrap();
            assert_eq!(cursor.update, update(&[shown]));
        }
        assert!(cursor_as(&update(&["7"]), "Vera").is_err());
        assert!(cursor_as(&update(&["{}", "{}"]), "Vera").unwrap().is_none());
    }

    #[test]
    fn awareness_removal_names_each_client_with_a_newer_clock() {
        let mut update = Vec::new();
        write_varuint(&mut update, 2);
        for (id, clock, state) in [(7u64, 3u64, r#"{"user":"a"}"#), (900, 1, "{}")] {
            write_varuint(&mut update, id);
            write_varuint(&mut update, clock);
            write_string(&mut update, state);
        }
        let clients = awareness_clients(&update).unwrap();
        assert_eq!(clients, [(7, 3), (900, 1)]);
        let removal = awareness_removal(clients.into_iter());
        assert_eq!(awareness_clients(&removal).unwrap(), [(7, 4), (900, 2)]);
    }
}
