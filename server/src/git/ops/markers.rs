//! Conflicts as a file's text shows them, between Git's markers. Which files
//! have one isn't told by this, but by what is `held`.

use anyhow::Result;

use super::line_hunks;
use crate::git::parts::{Part, also_or_clash, parts};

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
    Ok(marked(
        also_or_clash(base, mine, theirs)?,
        mine,
        theirs,
        name,
    ))
}

/// The same, where changes that touch clash too, as when main's come in.
pub fn with_mains(base: Option<&str>, mine: &str, theirs: &str, name: &str) -> Result<String> {
    Ok(marked(parts(base, mine, theirs)?, mine, theirs, name))
}

fn marked(parts: Vec<Part>, mine: &str, theirs: &str, name: &str) -> String {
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
    for part in parts {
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
    text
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
    let at = text
        .lines()
        .position(|line| is_leftover(line) && !is_known(versions, line))?;
    Some(at + 1)
}

/// Whether a version of the file has this line, so that nobody left it.
fn is_known(versions: &[String], line: &str) -> bool {
    versions.iter().any(|text| text.lines().any(|l| l == line))
}

/// Whether `text` has a whole marker line of a conflict with `name` that no
/// version of the file has.
pub(super) fn has_marker(versions: &[String], name: &str, text: &str) -> bool {
    let name = name.replace(char::is_control, " ");
    text.lines().any(|line| {
        let is = |mark: char, name: &str| {
            let size = run(line, mark);
            size >= SIZE && line[size..].trim() == name.trim()
        };
        (is('<', MINE) || is('>', &name)) && !is_known(versions, line)
    })
}

/// Whether `text` has such a line outside its complete conflicts, so that those
/// don't show all there is to settle. Inside one it is taken as typed, which is
/// too lenient for changing the text by it.
pub(super) fn is_broken(versions: &[String], name: &str, text: &str) -> bool {
    let all: Vec<&str> = text.split('\n').collect();
    let mut outside = all.clone();
    for [mine, _, end] in blocks(&all) {
        outside[mine..=end].fill("");
    }
    first_leftover(versions, name, &outside.join("\n")).is_some()
}

/// Which lines are the markers of each complete conflict.
fn blocks(lines: &[&str]) -> Vec<[usize; 3]> {
    let mut blocks = Vec::new();
    // The open conflict: how long its markers are, and where they are.
    let mut open: Option<(usize, usize, Option<usize>)> = None;
    for (at, line) in lines.iter().enumerate() {
        let start = run(line, '<');
        if start >= open.map_or(SIZE, |(size, ..)| size) {
            open = Some((start, at, None));
        } else if let Some((size, mine, between)) = open {
            if between.is_none() && run(line, '=') == size {
                open = Some((size, mine, Some(at)));
            } else if run(line, '>') == size {
                blocks.extend(between.map(|between| [mine, between, at]));
                open = None;
            }
        }
    }
    blocks
}

/// The text for Typst, with this session's side of each conflict. In Typst code
/// the rest of one is comments, so that every line keeps its number.
pub fn mine_only(text: &str, is_code: bool) -> String {
    let all: Vec<&str> = text.split('\n').collect();
    let mut lines: Vec<Option<&str>> = all.iter().copied().map(Some).collect();
    let instead = is_code.then_some("//");
    for [mine, between, end] in blocks(&all) {
        lines[mine] = instead;
        lines[between..=end].fill(instead);
    }
    let lines: Vec<&str> = lines.into_iter().flatten().collect();
    lines.join("\n")
}

/// `text`, whose complete conflicts are with `old`, with those and the changes
/// since then to `new`. This session's sides stay, and what was typed on the
/// other side of one goes to it.
pub(super) fn redrawn(old: &str, new: &str, text: &str, name: &str) -> Result<String> {
    let (base, mine) = taken_out(old, text)?;
    with_mains(Some(&base), &mine, new, name)
}

/// The two sides to put `text` together from again, whose complete conflicts are
/// with `old`: that, and this session's, with what was typed on the other side.
pub(super) fn taken_out(old: &str, text: &str) -> Result<(String, String)> {
    // Not a line of any version, so what is in its place clashes.
    const CLASH: &str = "\0\n";
    let all: Vec<&str> = text.split_inclusive('\n').collect();
    let old_lines: Vec<&str> = old.split_inclusive('\n').collect();
    let blocks = blocks(&all);
    let mut theirs: Vec<&str> = Vec::new();
    let mut sides = Vec::new();
    let mut done = 0;
    for [start, between, end] in &blocks {
        theirs.extend(&all[done..*start]);
        let from = theirs.len();
        theirs.extend(&all[between + 1..*end]);
        sides.push(from..theirs.len());
        done = end + 1;
    }
    theirs.extend(&all[done..]);
    // Saving writes every line ending alike, which is nothing anyone typed.
    let plain = |text: &str| text.replace("\r\n", "\n");
    let hunks = line_hunks(plain(old).as_bytes(), plain(&theirs.concat()).as_bytes())?;
    // Where lines of `theirs` are in `old`.
    let place = |side: &std::ops::Range<usize>| {
        let at = |line: usize, is_end: bool| {
            let mut old_at = line;
            for (was, is) in &hunks {
                if is.end < line || (is.end == line && !(is_end && is.start < line)) {
                    old_at = was.end + (line - is.end);
                } else if is.start < line {
                    return if is_end { was.end } else { was.start };
                } else {
                    break;
                }
            }
            old_at
        };
        let from = at(side.start, false);
        from..at(side.end, true).max(from)
    };
    let (mut base, mut mine) = (String::new(), String::new());
    let (mut old_done, mut done) = (0, 0);
    for ([start, between, end], side) in blocks.iter().zip(&sides) {
        let was = place(side);
        let was = was.start.max(old_done)..was.end.max(old_done);
        base.extend(old_lines[old_done..was.start].iter().copied());
        base.push_str(CLASH);
        mine.extend(all[done..*start].iter().copied());
        mine.extend(all[start + 1..*between].iter().copied());
        let typed = theirs[side.clone()].concat();
        let unedited = old_lines[was.clone()].concat();
        // The marker after it may have needed a line ending.
        let is_closed = !unedited.is_empty() && !unedited.ends_with('\n');
        let is_same = match plain(&typed).strip_prefix(&plain(&unedited)) {
            Some("") => true,
            Some(more) => is_closed && more == "\n",
            None => false,
        };
        if !is_same {
            mine.push_str(&typed);
        }
        (old_done, done) = (was.end, end + 1);
    }
    base.extend(old_lines[old_done..].iter().copied());
    mine.extend(all[done..].iter().copied());
    Ok((base, mine))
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
    fn a_conflict_is_drawn_again_when_the_other_side_changes() {
        let base = "a\nb\nc\nd\ne\n";
        let old = "a\nB\nc\nD\ne\n";
        let text = with_mains(Some(base), "a\nmine\nc\nours\ne\n", old, "main").unwrap();
        let clash = |mine: &str, theirs: &str| {
            format!("<<<<<<< This session\n{mine}\n=======\n{theirs}\n>>>>>>> main\n")
        };
        let (first, second) = (clash("mine", "B"), clash("ours", "D"));
        assert_eq!(text, format!("a\n{first}c\n{second}e\n"));
        let again = |text: &str, new: &str| redrawn(old, new, text, "main").unwrap();
        assert_eq!(again(&text, old), text);
        let new = "a\nB2\nc\nD\ne\n";
        let changed = format!("a\n{}c\n{second}e\n", clash("mine", "B2"));
        assert_eq!(again(&text, new), changed);
        assert_eq!(redrawn(new, new, &changed, "main").unwrap(), changed);
        // One that was settled stays so, unless main changes its lines.
        let settled = format!("a\nmine\nc\n{second}e\n");
        assert_eq!(
            again(&settled, "a\nB\nc\nD2\ne\n"),
            format!("a\nmine\nc\n{}e\n", clash("ours", "D2"))
        );
        assert_eq!(again(&settled, new), changed);
        // What was typed in main's side is not lost.
        let typed = text.replace("\nB\n", "\nB, typed\n");
        assert_eq!(
            again(&typed, new),
            format!("a\n{}c\n{second}e\n", clash("mine\nB, typed", "B2"))
        );
        // A save that writes main's line endings differently types nothing.
        let saved = text.replace('\n', "\r\n");
        let (_, mine) = taken_out(old, &saved).unwrap();
        assert_eq!(mine, "a\r\nmine\r\nc\r\nours\r\ne\r\n");
        // Main's side is what is here, or main dropped its lines.
        assert_eq!(
            again(&text, "a\nmine\nc\nD\ne\n"),
            format!("a\nmine\nc\n{second}e\n")
        );
        let gone = "<<<<<<< This session\nmine\n=======\n>>>>>>> main\n";
        assert_eq!(
            again(&text, "a\nc\nD\ne\n"),
            format!("a\n{gone}c\n{second}e\n")
        );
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
