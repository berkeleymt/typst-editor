//! Conflicts in a file's own text, between Git's markers. The text is all there
//! is of one: it is settled once its markers are gone.

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;
use ts_rs::TS;

use super::{Open, changed_files, read_file, renames};
use crate::git::parts::{Part, parts};

/// The start of the first and the last line of a conflict.
const MINE: &str = "<<<<<<< ";
const BETWEEN: &str = "=======";
const THEIRS: &str = ">>>>>>> ";

/// `mine` with the changes from `base` to `theirs`. Where they clash, both
/// versions are in it, that of `theirs` with a name.
pub fn with_conflicts(base: &str, mine: &str, theirs: &str, name: &str) -> Result<String> {
    let is_crlf = [mine, theirs].iter().any(|text| text.contains("\r\n"));
    let ending = if is_crlf { "\r\n" } else { "\n" };
    // The next marker has to start a line.
    let closed = |text: String| {
        let is_open = !text.is_empty() && !text.ends_with('\n');
        text + if is_open { ending } else { "" }
    };
    let name = name.replace(char::is_control, " ");
    let mut text = String::new();
    for part in parts(Some(base), mine, theirs)? {
        match part {
            Part::Agreed { text: agreed } => text.push_str(&agreed),
            Part::Clash { mine, theirs, .. } => {
                let (mine, theirs) = (closed(mine), closed(theirs));
                text = closed(text);
                text.push_str(&format!(
                    "{MINE}This session{ending}{mine}{BETWEEN}{ending}{theirs}{THEIRS}{name}{ending}"
                ));
            }
        }
    }
    Ok(text)
}

fn is_marker(line: &str) -> bool {
    line.starts_with(MINE) || line.starts_with(THEIRS)
}

/// The line of the first marker in `text` that isn't in `base`: a text about
/// Git may have some.
fn first_marker(base: &str, text: &str) -> Option<usize> {
    let known: Vec<&str> = base.lines().filter(|line| is_marker(line)).collect();
    let mut lines = text.lines();
    let at = lines.position(|line| is_marker(line) && !known.contains(&line))?;
    Some(at + 1)
}

/// A file with a conflict in its text.
#[derive(Serialize, TS)]
#[ts(export)]
pub struct Unsettled {
    pub path: String,
    /// Where its first one starts, counting from 1.
    pub line: usize,
}

/// The session's files with a conflict in their text.
pub fn unsettled(repo: &Repository, open: Open) -> Result<Vec<Unsettled>> {
    let renames = renames(repo, open.base, open.id)?;
    let text = |commit: Oid, path: &str| -> Result<String> {
        let bytes = read_file(repo, commit, path)?.unwrap_or_default();
        Ok(String::from_utf8(bytes).unwrap_or_default())
    };
    let mut found = Vec::new();
    for file in changed_files(repo, open.base, open.id)? {
        let now = text(open.id, &file.path)?;
        if !now.lines().any(is_marker) {
            continue;
        }
        let renamed = renames.iter().find(|(_, to)| *to == file.path);
        let was = renamed.map_or(&file.path, |(from, _)| from);
        if let Some(line) = first_marker(&text(open.base, was)?, &now) {
            let path = file.path;
            found.push(Unsettled { path, line });
        }
    }
    Ok(found)
}

/// The text for Typst, with this session's side of each conflict. The rest of
/// one is comments, so that every line keeps its number.
pub fn mine_only(text: &str) -> String {
    let mut lines: Vec<&str> = text.split('\n').collect();
    let mut at = 0;
    while let Some(start) = (at..lines.len()).find(|i| lines[*i].starts_with(MINE)) {
        let is_next = |i: &usize| lines[*i].starts_with(MINE);
        let end = (start + 1..lines.len()).find(|i| is_next(i) || lines[*i].starts_with(THEIRS));
        let Some(end) = end else { break };
        let between = (start..end).find(|i| lines[*i].trim_end() == BETWEEN);
        at = end;
        if let Some(between) = between.filter(|_| !is_next(&end)) {
            lines[start] = "//";
            lines[between..=end].fill("//");
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_clashes_is_between_markers() {
        let text = with_conflicts("a\nb\nc\nd", "a\nB\nc\nd", "a\nx\nc\nD", "Before “X”").unwrap();
        let clash = "<<<<<<< This session\nB\n=======\nx\n>>>>>>> Before “X”\n";
        assert_eq!(text, format!("a\n{clash}c\nD"));
        assert_eq!(first_marker("a\n", &text), Some(2));
        assert_eq!(first_marker(&text, &text), None);
        assert_eq!(mine_only(&text), "a\n//\nB\n//\n//\n//\nc\nD");
        // One that someone is halfway through settling is left as it is.
        let half = "<<<<<<< This session\nB\n";
        assert_eq!(mine_only(half), half);
        assert_eq!(first_marker("", half), Some(1));
    }
}
