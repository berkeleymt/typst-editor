//! Finding text in the files of a commit.

use std::borrow::Cow;

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;

use super::list_files;

#[derive(Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct SearchHit {
    pub path: String,
    /// Counted from 1.
    #[ts(type = "number")]
    pub line: usize,
    /// Where the match starts in the line, counted from 1 in UTF-16 units as the editor does.
    #[ts(type = "number")]
    pub column: usize,
    /// The line, or the part of it around the match.
    pub text: String,
}

/// The text of a file, or None if it isn't a text file. Excel also saves CSV
/// files as UTF-16, which starts with a byte order mark, and as Windows-1252,
/// which nothing marks.
fn readable(bytes: &[u8]) -> Option<Cow<'_, str>> {
    use encoding_rs::{UTF_16BE, UTF_16LE, WINDOWS_1252};
    if let Some((encoding, mark)) = encoding_rs::Encoding::for_bom(bytes)
        && (encoding == UTF_16LE || encoding == UTF_16BE)
    {
        return encoding.decode_without_bom_handling_and_without_replacement(&bytes[mark..]);
    }
    // A PDF can look like text, but what it says isn't written there as such.
    if bytes.contains(&0) || bytes.starts_with(b"%PDF-") {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.into());
    }
    // Any bytes can be read as Windows-1252, but only text has no control characters.
    let is_text = |b: &u8| !b.is_ascii_control() || b.is_ascii_whitespace();
    bytes
        .iter()
        .all(is_text)
        .then(|| WINDOWS_1252.decode_without_bom_handling(bytes).0)
}

/// Where `query`, in lower case, first is in `line`, ignoring case.
fn find_ignoring_case(line: &str, query: &str) -> Option<usize> {
    let at = line.to_lowercase().find(query)?;
    // A letter's lower case can be longer or shorter than the letter.
    let mut lower = 0;
    line.char_indices().find_map(|(start, c)| {
        lower += c.to_lowercase().map(char::len_utf8).sum::<usize>();
        (at < lower).then_some(start)
    })
}

/// Cuts a long line to the part around the byte `at`, so that one minified
/// file can't flood the results.
fn around(line: &str, at: usize) -> String {
    const LONGEST: usize = 200;
    const BEFORE: usize = 40;
    let start = line.len() - line.trim_start().len();
    let line = line.trim_end();
    if line[start..].chars().count() <= LONGEST {
        return line[start..].to_owned();
    }
    let before = line[start..at].chars().count();
    let skipped = before.saturating_sub(BEFORE);
    let shown: String = line[start..].chars().skip(skipped).take(LONGEST).collect();
    let ellipsis = if skipped > 0 { "…" } else { "" };
    format!("{ellipsis}{shown}")
}

/// Lines containing `query` (ignoring case) in the text files at `commit`.
pub fn search(repo: &Repository, commit: Oid, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    let query = query.to_lowercase();
    let mut hits = Vec::new();
    for file in list_files(repo, commit)? {
        let blob = repo.find_blob(Oid::from_str(&file.blob)?)?;
        let Some(text) = readable(blob.content()) else {
            continue;
        };
        for (index, line) in text.lines().enumerate() {
            if let Some(at) = find_ignoring_case(line, &query) {
                hits.push(SearchHit {
                    path: file.path.clone(),
                    line: index + 1,
                    column: line[..at].encode_utf16().count() + 1,
                    text: around(line, at),
                });
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::super::{tests::fixture, *};
    use super::*;

    #[test]
    fn search_finds_lines_ignoring_case() {
        let (_dir, _remote, repo) = fixture();
        let head = branch_head(&repo, "main").unwrap();
        assert_eq!(
            search(&repo, head, "TITLE", 50).unwrap(),
            [SearchHit {
                path: "main.typ".into(),
                line: 1,
                column: 3,
                text: "= Title".into()
            }]
        );
        assert_eq!(
            search(&repo, head, "let", 50).unwrap()[0].path,
            "lib/util.typ"
        );
        assert!(search(&repo, head, "absent", 50).unwrap().is_empty());
    }
}
