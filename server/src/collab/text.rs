//! The text inside a Yjs document.

use anyhow::Result;
use yrs::{
    Doc, GetString, IdSet, In, ReadTxn, StateVector, Text, Transact, Update, WriteTxn,
    types::Delta, updates::decoder::Decode,
};

use crate::git::ops::changed_lines;

/// The shared text inside each document; the web app uses the same name.
pub const TEXT: &str = "content";

/// The document that `snapshot` and the `updates` since are of.
pub fn read(snapshot: &[u8], updates: &[Vec<u8>]) -> Result<Doc> {
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(Update::decode_v1(snapshot)?)?;
        for update in updates {
            txn.apply_update(Update::decode_v1(update)?)?;
        }
        // What came with an edit that couldn't be used whole (see `apply`).
        txn.prune_pending();
    }
    Ok(doc)
}

pub fn content(doc: &Doc) -> String {
    doc.get_or_insert_text(TEXT).get_string(&doc.transact())
}

/// The document's whole state, as one update.
pub fn whole(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

pub fn unix_lines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Makes the document read `text` by replacing only the parts that differ, so
/// that edits made elsewhere to the rest of it still land where they were
/// typed. Answers with the edit, if that takes one.
pub fn set_text(doc: &Doc, text: &str) -> Result<Option<Vec<u8>>> {
    let shared = doc.get_or_insert_text(TEXT);
    let mut txn = doc.transact_mut();
    let current = shared.get_string(&txn);
    if current == text {
        return Ok(None);
    }
    let before = txn.state_vector();
    // Without a newline at its end, a last line that text is added after would
    // count as changed, and could be matched with a later copy of itself. So
    // both get one for now.
    let (old_lacks, new_lacks) = (!current.ends_with('\n'), !text.ends_with('\n'));
    let with_newline = |text: &str, lacks: bool| format!("{text}{}", if lacks { "\n" } else { "" });
    let (old, new) = (
        with_newline(&current, old_lacks),
        with_newline(text, new_lacks),
    );
    let parts = changed_parts(&old, &new)?;
    if old_lacks {
        shared.insert(&mut txn, current.len() as u32, "\n");
    }
    // One delta, because finding each part's place from the start again takes
    // seconds when thousands of lines changed.
    let mut delta: Vec<Delta<In>> = Vec::new();
    let mut done = 0;
    for (at, old, new) in parts {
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
        let start = at + prefix;
        // The new text goes in after the first removed character, so that text
        // someone typed offline right before or after the old text ends up on
        // the same side of the new text.
        let removed = &old[prefix..old.len() - suffix];
        let first = removed.chars().next().map_or(0, char::len_utf8);
        let inserted = &new[prefix..new.len() - suffix];
        // Each step covers this many bytes, and one that covers none is left out.
        let steps = [
            (start - done, Delta::retain((start - done) as u32)),
            (first, Delta::Deleted(first as u32)),
            (inserted.len(), Delta::insert(inserted)),
            (
                removed.len() - first,
                Delta::Deleted((removed.len() - first) as u32),
            ),
        ];
        delta.extend(
            steps
                .into_iter()
                .filter(|(len, _)| *len > 0)
                .map(|(_, step)| step),
        );
        done = start + removed.len();
    }
    shared.apply_delta(&mut txn, delta);
    if new_lacks {
        shared.remove_range(&mut txn, text.len() as u32, 1);
    }
    Ok(Some(txn.encode_diff_v1(&before)))
}

/// The lines that differ, as (offset in `old`, old text, new text), in order.
/// Lines changed one for one are separate parts.
fn changed_parts<'a>(old: &'a str, new: &'a str) -> Result<Vec<(usize, &'a str, &'a str)>> {
    let (old_at, new_at) = (line_offsets(old), line_offsets(new));
    let changed = changed_lines(old.as_bytes(), new.as_bytes())?.into_iter();
    Ok(changed
        .map(|(o, n)| {
            let old_text = &old[old_at[o.start]..old_at[o.end]];
            (
                old_at[o.start],
                old_text,
                &new[new_at[n.start]..new_at[n.end]],
            )
        })
        .collect())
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

/// How a browser's edit compares to the document.
#[derive(Debug, PartialEq, Eq)]
pub enum Edit {
    New,
    /// The document has all of it.
    Known,
    /// It builds on something that the document lacks.
    Ahead,
}

pub fn compare(edit: &[u8], doc: &Doc) -> Result<Edit> {
    let edit = Update::decode_v1(edit)?;
    let has = doc.transact().snapshot();
    let starts = edit.state_vector_lower();
    let mut is_ahead = starts
        .iter()
        .any(|(client, clock)| *clock > has.state_map.get(client));
    let is_past = |ids: &IdSet| {
        ids.iter().any(|(client, ranges)| {
            let end = ranges.iter().map(|range| range.end).max();
            end > Some(has.state_map.get(client))
        })
    };
    // Deleting text adds nothing to the state vector.
    let added = edit.insertions(true);
    let deleted = edit.delete_set().diff(&has.delete_set);
    is_ahead |= is_past(&deleted.diff(&added));
    Ok(if is_ahead {
        Edit::Ahead
    } else if is_past(&added) || !deleted.is_empty() {
        Edit::New
    } else {
        Edit::Known
    })
}

/// Applies an edit, and says whether that was possible for all of it.
pub fn apply(doc: &Doc, edit: &[u8]) -> Result<bool> {
    let mut txn = doc.transact_mut();
    txn.apply_update(Update::decode_v1(edit)?)?;
    let is_whole = !txn.has_missing_updates();
    if !is_whole {
        // Kept, it would make every later edit look like this one.
        txn.prune_pending();
    }
    Ok(is_whole)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the edit was to the document, which has it after this.
    fn receive(doc: &Doc, edit: &[u8]) -> Edit {
        let found = compare(edit, doc).unwrap();
        assert!(apply(doc, edit).unwrap());
        found
    }

    /// The update a browser would send for `edit`, and the browser's document after it.
    fn edit(browser: &Doc, edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut)) -> Vec<u8> {
        let before = browser.transact().state_vector();
        let text = browser.get_or_insert_text("content");
        let mut txn = browser.transact_mut();
        edit(&text, &mut txn);
        txn.encode_diff_v1(&before)
    }

    #[test]
    fn a_deletion_alone_counts_as_a_change() {
        let browser = Doc::new();
        let server = Doc::new();
        let typed = edit(&browser, |text, txn| text.insert(txn, 0, "hello world"));
        assert_eq!(receive(&server, &typed), Edit::New);

        let deleted = edit(&browser, |text, txn| text.remove_range(txn, 5, 6));
        assert_eq!(receive(&server, &deleted), Edit::New);
        assert_eq!(content(&server), "hello");
    }

    #[test]
    fn rewriting_every_line_of_a_big_text_is_quick() {
        let rows = |name: &str| {
            (0..10_000)
                .map(|i| format!("{name} é {i}\n"))
                .collect::<String>()
        };
        let doc = Doc::new();
        set_text(&doc, &rows("old")).unwrap();
        let start = std::time::Instant::now();
        assert!(set_text(&doc, &rows("new")).unwrap().is_some());
        assert!(start.elapsed() < std::time::Duration::from_secs(3));
        assert_eq!(content(&doc), rows("new"));
    }

    #[test]
    fn every_kind_of_change_at_once_reads_right() {
        let doc = Doc::new();
        for text in [
            "",
            "a\nb\nc\nd",
            "é a\nb!\nd\ne\n",
            "b!\nnew\nmore\nd é",
            "\nd",
            "",
        ] {
            set_text(&doc, text).unwrap();
            assert_eq!(content(&doc), text);
        }
    }

    #[test]
    fn text_typed_offline_beside_a_replaced_line_stays_on_its_side() {
        for (server, browser) in [(1, 2), (2, 1)] {
            for (at, typed, expected) in [
                (2, "// note\n", "a\n// note\nParagraph\nb\n"),
                (8, " // note", "a\nParagraph // note\nb\n"),
            ] {
                let doc = Doc::with_client_id(server);
                let offline = Doc::with_client_id(browser);
                set_text(&doc, "a\né Old\nb\n").unwrap();
                receive(&offline, &whole(&doc));
                let typed = edit(&offline, |text, txn| text.insert(txn, at, typed));
                set_text(&doc, "a\nParagraph\nb\n").unwrap();
                receive(&doc, &typed);
                assert_eq!(content(&doc), expected);
            }
        }
    }

    #[test]
    fn a_resend_is_not_a_change() {
        let browser = Doc::new();
        let server = Doc::new();
        let typed = edit(&browser, |text, txn| text.insert(txn, 0, "hello world"));
        let deleted = edit(&browser, |text, txn| text.remove_range(txn, 0, 6));
        assert_eq!(receive(&server, &typed), Edit::New);
        assert_eq!(receive(&server, &deleted), Edit::New);
        assert_eq!(receive(&server, &typed), Edit::Known);
        assert_eq!(receive(&server, &deleted), Edit::Known);
        assert_eq!(content(&server), "world");
    }
}
