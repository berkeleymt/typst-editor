//! Conflicts in a file's own text, between Git's markers. The text is all there
//! is of one: it is settled once its markers are gone.

use anyhow::Result;
use git2::{Oid, Repository};
use serde::Serialize;
use ts_rs::TS;

use super::{Open, changed_files, read_file, renames};
use crate::git::parts::{Part, also_or_clash};

/// How long markers are, unless a text has lines like them.
const SIZE: usize = 7;

/// How often a line starts with `mark`, if that's all of the line, or a space follows.
fn run(line: &str, mark: char) -> usize {
    let rest = line.trim_start_matches(mark);
    let is_marker = match mark {
        '=' => rest.trim_end().is_empty(),
        _ => rest.starts_with(' '),
    };
    if is_marker {
        line.len() - rest.len()
    } else {
        0
    }
}

/// Of a size that no line in either text has.
fn size_for(mine: &str, theirs: &str) -> usize {
    let lines = || mine.lines().chain(theirs.lines());
    let sides = lines().map(|line| run(line, '<').max(run(line, '>')));
    let mut size = SIZE.max(sides.max().unwrap_or_default() + 1);
    while lines().any(|line| run(line, '=') == size) {
        size += 1;
    }
    size
}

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
    let size = size_for(mine, theirs);
    let [open, between, close] = ["<", "=", ">"].map(|mark| mark.repeat(size));
    let mut text = String::new();
    for part in also_or_clash(base, mine, theirs)? {
        match part {
            Part::Agreed { text: agreed } => text.push_str(&agreed),
            Part::Clash { mine, theirs, .. } => {
                let (mine, theirs) = (closed(mine), closed(theirs));
                text = closed(text);
                text.push_str(&format!(
                    "{open} This session{ending}{mine}{between}{ending}{theirs}{close} {name}{ending}"
                ));
            }
        }
    }
    Ok(text)
}

/// The middle one alone only counts in Typst code: Markdown underlines headings
/// like that.
fn is_marker(line: &str, is_code: bool) -> bool {
    run(line, '<') >= SIZE || run(line, '>') >= SIZE || (is_code && run(line, '=') == SIZE)
}

/// The line of the first marker in `text` that isn't in `base`: a text about
/// Git may have some.
fn first_marker(base: &str, text: &str, is_code: bool) -> Option<usize> {
    let is_marker = |line: &&str| is_marker(line, is_code);
    let known: Vec<&str> = base.lines().filter(is_marker).collect();
    let mut lines = text.lines();
    let at = lines.position(|line| is_marker(&line) && !known.contains(&line))?;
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
        let is_code = file.path.ends_with(".typ");
        if !now.lines().any(|line| is_marker(line, is_code)) {
            continue;
        }
        let renamed = renames.iter().find(|(_, to)| *to == file.path);
        let was = renamed.map_or(&file.path, |(from, _)| from);
        if let Some(line) = first_marker(&text(open.base, was)?, &now, is_code) {
            let path = file.path;
            found.push(Unsettled { path, line });
        }
    }
    Ok(found)
}

/// The text for Typst, with this session's side of each conflict. In Typst code
/// the rest of one is comments, so that every line keeps its number.
pub fn mine_only(text: &str, is_code: bool) -> String {
    let mut lines: Vec<Option<&str>> = text.split('\n').map(Some).collect();
    let instead = is_code.then_some("//");
    // The open conflict: how long its markers are, and where they are.
    let mut open: Option<(usize, usize, Option<usize>)> = None;
    for at in 0..lines.len() {
        let line = lines[at].unwrap_or_default();
        let start = run(line, '<');
        if start >= open.map_or(SIZE, |(size, ..)| size) {
            open = Some((start, at, None));
        } else if let Some((size, mine, between)) = open {
            if between.is_none() && run(line, '=') == size {
                open = Some((size, mine, Some(at)));
            } else if run(line, '>') == size {
                if let Some(between) = between {
                    lines[mine] = instead;
                    lines[between..=at].fill(instead);
                }
                open = None;
            }
        }
    }
    let lines: Vec<&str> = lines.into_iter().flatten().collect();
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
        assert_eq!(first_marker("a\n", &text, true), Some(2));
        assert_eq!(first_marker(&text, &text, true), None);
        assert_eq!(mine_only(&text, true), "a\n//\nB\n//\n//\n//\nc\nD");
        assert_eq!(mine_only(&text, false), "a\nB\nc\nD");
        assert_eq!(first_marker("", "=======\n", true), Some(1));
        assert_eq!(first_marker("", "Title\n=======\n", false), None);
        // One that someone is halfway through settling is left as it is.
        let half = "<<<<<<< This session\nB\n";
        assert_eq!(mine_only(half, true), half);
        assert_eq!(first_marker("", half, true), Some(1));
    }

    #[test]
    fn markers_are_longer_than_lines_like_them() {
        let mine = "Title\n=======\n<<<<<<<< x\n";
        let text = with_conflicts("a\n", mine, "b\n", "X").unwrap();
        let [open, between, close] = ["<", "=", ">"].map(|mark| mark.repeat(9));
        let clash = format!("{open} This session\n{mine}{between}\nb\n{close} X\n");
        assert_eq!(text, clash);
        assert_eq!(mine_only(&text, false), mine);
    }
}
