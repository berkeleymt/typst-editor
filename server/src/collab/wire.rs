//! The session websocket's binary frames: `[kind u8][path: varstring][payload]`.
//! Integers and strings use lib0's encoding, like the Yjs payloads they carry.

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    /// Client: start following a document, optionally naming the `doc_id` its
    /// saved copy belongs to. Server: the document's `doc_id` (16 bytes).
    Open = 0,
    /// A state vector: "send me what I'm missing".
    StateVector = 1,
    /// A Yjs update.
    Update = 2,
    /// A y-protocols awareness update (cursors, names).
    Awareness = 3,
    /// Client: stop following. Server: the document is gone (deleted, renamed, not text).
    Close = 4,
    /// Server: the document was renamed; the payload is its new path.
    Moved = 5,
}

pub struct Frame<'a> {
    pub kind: Kind,
    pub path: &'a str,
    pub payload: &'a [u8],
}

pub fn decode(bytes: &[u8]) -> Result<Frame<'_>> {
    let (&kind, rest) = bytes.split_first().ok_or_else(|| anyhow!("empty frame"))?;
    let kind = match kind {
        0 => Kind::Open,
        1 => Kind::StateVector,
        2 => Kind::Update,
        3 => Kind::Awareness,
        4 => Kind::Close,
        5 => Kind::Moved,
        other => bail!("unknown frame kind {other}"),
    };
    let mut reader = Reader(rest);
    let path = reader.string()?;
    Ok(Frame {
        kind,
        path,
        payload: reader.0,
    })
}

pub fn encode(kind: Kind, path: &str, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 5 + path.len() + payload.len());
    out.push(kind as u8);
    write_string(&mut out, path);
    out.extend_from_slice(payload);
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

    pub fn string(&mut self) -> Result<&'a str> {
        let len = usize::try_from(self.varuint()?)?;
        if len > self.0.len() {
            bail!("truncated string");
        }
        let (s, rest) = self.0.split_at(len);
        self.0 = rest;
        Ok(std::str::from_utf8(s)?)
    }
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

/// An awareness update with only the clients `allowed` lets through, each
/// shown under `name`, whatever name the browser sent.
pub fn awareness_as(update: &[u8], name: &str, allowed: impl Fn(u64) -> bool) -> Result<Vec<u8>> {
    let mut reader = Reader(update);
    let mut kept = 0;
    let mut entries = Vec::new();
    for _ in 0..reader.varuint()? {
        let (id, clock) = (reader.varuint()?, reader.varuint()?);
        let mut state: Value = serde_json::from_str(reader.string()?)?;
        if !allowed(id) {
            continue;
        }
        match &mut state {
            Value::Null => {}
            Value::Object(fields) => {
                let user = fields.entry("user").or_insert_with(|| json!({}));
                if !user.is_object() {
                    *user = json!({});
                }
                user["name"] = name.into();
            }
            _ => bail!("an awareness state must be an object"),
        }
        write_varuint(&mut entries, id);
        write_varuint(&mut entries, clock);
        write_string(&mut entries, &state.to_string());
        kept += 1;
    }
    let mut out = Vec::new();
    write_varuint(&mut out, kept);
    out.extend(entries);
    Ok(out)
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
    fn frames_round_trip() {
        let bytes = encode(Kind::Update, "notes/ünïcode.typ", &[1, 2, 3]);
        let frame = decode(&bytes).unwrap();
        assert_eq!(frame.kind, Kind::Update);
        assert_eq!(frame.path, "notes/ünïcode.typ");
        assert_eq!(frame.payload, [1, 2, 3]);
        assert!(decode(&[]).is_err());
        assert!(decode(&[9, 0]).is_err());
        assert!(decode(&[2, 5, b'a']).is_err());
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
    fn awareness_is_shown_under_the_given_name() {
        let update = |entries: &[(u64, &str)]| {
            let mut out = Vec::new();
            write_varuint(&mut out, entries.len() as u64);
            for (id, state) in entries {
                write_varuint(&mut out, *id);
                write_varuint(&mut out, 1);
                write_string(&mut out, state);
            }
            out
        };
        let sent = update(&[
            (1, r#"{"cursor":5,"user":{"color":"red","name":"Oliver"}}"#),
            (2, r#"{"user":"Oliver"}"#),
            (3, "{}"),
            (4, "null"),
            (5, "{}"),
        ]);
        let shown = update(&[
            (1, r#"{"cursor":5,"user":{"color":"red","name":"Vera"}}"#),
            (2, r#"{"user":{"name":"Vera"}}"#),
            (3, r#"{"user":{"name":"Vera"}}"#),
            (4, "null"),
        ]);
        assert_eq!(awareness_as(&sent, "Vera", |id| id != 5).unwrap(), shown);
        assert!(awareness_as(&update(&[(1, "7")]), "Vera", |_| true).is_err());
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
