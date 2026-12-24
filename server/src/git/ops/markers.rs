//! Conflicts as a file's text shows them, between Git's markers. Which files
//! have one isn't told by this, but by what is `held`.

use anyhow::Result;

use crate::git::parts::{Part, also_or_clash};

/// What the session's side is called.
const MINE: &str = "This session";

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
                    "{open} {MINE}{ending}{mine}{between}{ending}{theirs}{close} {name}{ending}"
                ));
            }
        }
    }
    Ok(text)
}

/// The line of the first thing in `text` that looks like a marker or what is
/// left of one, and that no version of the file has. `name` is that of the
/// other side.
pub(super) fn first_leftover(versions: &[String], name: &str, text: &str) -> Option<usize> {
    let name = name.replace(char::is_control, " ");
    let is_leftover = |line: &str| {
        let line = line.trim();
        // Fewer marks than this can be a quote in a quote, unless the start of the name follows.
        let is_cut = |mark: char, name: &str| {
            let rest = line.trim_start_matches(mark);
            let (size, rest) = (line.len() - rest.len(), rest.trim());
            size >= 4
                || (size > 0 && rest.ends_with(name.trim()))
                || (size > 1 && !rest.is_empty() && name.starts_with(rest))
        };
        let is_between = line.len() > 2 && line.chars().all(|c| c == '=');
        is_cut('<', MINE) || is_cut('>', &name) || is_between || line == MINE || line == name.trim()
    };
    let known = |line: &str| versions.iter().any(|text| text.lines().any(|l| l == line));
    let at = text
        .lines()
        .position(|line| is_leftover(line) && !known(line))?;
    Some(at + 1)
}

/// Whether `text` has a whole marker line of a conflict with `name` that no
/// version of the file has.
pub(super) fn has_marker(versions: &[String], name: &str, text: &str) -> bool {
    let name = name.replace(char::is_control, " ");
    let known = |line: &str| versions.iter().any(|text| text.lines().any(|l| l == line));
    text.lines().any(|line| {
        let is = |mark: char, name: &str| {
            let size = run(line, mark);
            size >= SIZE && line[size..].trim() == name.trim()
        };
        (is('<', MINE) || is('>', &name)) && !known(line)
    })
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
        assert_eq!(mine_only(&text, true), "a\n//\nB\n//\n//\n//\nc\nD");
        assert_eq!(mine_only(&text, false), "a\nB\nc\nD");
        // One that someone is halfway through settling is left as it is.
        let half = "<<<<<<< This session\nB\n";
        assert_eq!(mine_only(half, true), half);
    }

    #[test]
    fn broken_markers_are_left_over() {
        let versions = ["a\n", "Title\n=======\nB\n", "x\n"].map(str::to_owned);
        let left = |text: &str| first_leftover(&versions, "Before “X”", text);
        for line in [
            "<<<<<<< This session",
            "<<< This",
            "< This session",
            "This session",
            "=====",
            ">> Bef",
            "Before “X”",
        ] {
            assert_eq!(left(&format!("B\n{line}\nx\n")), Some(2), "{line}");
        }
        for line in [
            "=======",
            "== Heading",
            "= x",
            "==",
            "<label>",
            "In This session",
            ">> Conclusion",
            ">>",
            "",
        ] {
            assert_eq!(left(&format!("B\n{line}\nx\n")), None, "{line}");
        }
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
