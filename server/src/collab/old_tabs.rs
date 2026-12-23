//! The messages of browser tabs from before documents were known by their ids:
//! `[kind u8][path: varstring][payload]`. Remove once no such tab is left.

use anyhow::{Result, anyhow, bail};

use super::wire::{Reader, write_string};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    /// Client: start following a document, optionally naming the `doc_id` its
    /// saved copy belongs to. Server: the document's `doc_id` (16 bytes),
    /// followed by an `Update` with all of it if the client named none.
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
}
