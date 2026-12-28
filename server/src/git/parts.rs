//! Cuts a file changed on both sides into what merges by itself and what
//! clashes, from the same line diffs and by the same rule as Git's own merge.

use std::iter::Peekable;
use std::ops::Range;
use std::vec;

use anyhow::Result;
use serde::Serialize;

use super::ops::line_hunks;

/// A piece of a file changed in two places.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Part {
    /// Text there is no doubt about.
    Agreed { text: String },
    /// Two versions of the same lines.
    Clash {
        mine: String,
        theirs: String,
        /// Its first line in the session's version, from 0.
        at: usize,
        /// The same in the default branch's version.
        theirs_at: usize,
    },
}

/// The lines of `old` that differ and those of `new` in their place.
fn changes(old: &str, new: &str) -> Result<Vec<(Range<usize>, Range<usize>)>> {
    line_hunks(old.as_bytes(), new.as_bytes())
}

fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

#[derive(Default)]
struct Parts(Vec<Part>);

impl Parts {
    fn agree(&mut self, lines: &[&str]) {
        if lines.is_empty() {
            return;
        }
        match self.0.last_mut() {
            Some(Part::Agreed { text }) => text.extend(lines.iter().copied()),
            _ => self.0.push(Part::Agreed {
                text: lines.concat(),
            }),
        }
    }

    /// Lines that are the same in both versions at either end aren't in doubt.
    fn clash(&mut self, mine: &[&str], theirs: &[&str], at: usize, theirs_at: usize) {
        let same = |(a, b): &(&&str, &&str)| a == b;
        let start = mine.iter().zip(theirs).take_while(same).count();
        let (common, mine) = mine.split_at(start);
        let theirs = &theirs[start..];
        let ends = mine.iter().rev().zip(theirs.iter().rev());
        let end = ends.take_while(same).count();
        let (mine, after) = mine.split_at(mine.len() - end);
        let theirs = &theirs[..theirs.len() - end];
        self.agree(common);
        self.0.push(Part::Clash {
            mine: mine.concat(),
            theirs: theirs.concat(),
            at: at + start,
            theirs_at: theirs_at + start,
        });
        self.agree(after);
    }
}

/// Without `base`, every difference is a clash.
pub fn parts(base: Option<&str>, mine: &str, theirs: &str) -> Result<Vec<Part>> {
    let mut parts = Parts::default();
    match base {
        Some(base) => merge(&mut parts, base, mine, theirs)?,
        None => compare(&mut parts, mine, theirs)?,
    }
    Ok(parts.0)
}

fn compare(parts: &mut Parts, mine: &str, theirs: &str) -> Result<()> {
    let changes = changes(mine, theirs)?;
    let (mine, theirs) = (lines(mine), lines(theirs));
    let mut done = 0;
    for (ours, others) in changes {
        parts.agree(&mine[done..ours.start]);
        let (at, theirs_at) = (ours.start, others.start);
        done = ours.end;
        parts.clash(&mine[ours], &theirs[others], at, theirs_at);
    }
    parts.agree(&mine[done..]);
    Ok(())
}

/// Changes that overlap or touch are one clash, unless both sides made the same.
fn merge(parts: &mut Parts, base: &str, mine: &str, theirs: &str) -> Result<()> {
    let regions = regions(base.as_bytes(), mine.as_bytes(), theirs.as_bytes())?;
    let (base, mine, theirs) = (lines(base), lines(mine), lines(theirs));
    let mut done = 0;
    for region in regions {
        parts.agree(&base[done..region.base.start]);
        done = region.base.end;
        let (at, theirs_at) = (region.mine.start, region.theirs.start);
        let (mine, theirs) = (&mine[region.mine], &theirs[region.theirs]);
        match region.by {
            By::Theirs => parts.agree(theirs),
            By::Both if mine != theirs => parts.clash(mine, theirs, at, theirs_at),
            By::Mine | By::Both => parts.agree(mine),
        }
    }
    parts.agree(&base[done..]);
    Ok(())
}

/// Lines of the base that changed, and what each side has in their place.
/// Changes that overlap or touch are in one region; between regions, all three
/// have the same lines.
pub(super) struct Region {
    pub base: Range<usize>,
    pub mine: Range<usize>,
    pub theirs: Range<usize>,
    by: By,
}

enum By {
    Mine,
    Theirs,
    Both,
}

/// What changed from `base` on either side, from top to bottom.
pub(super) fn regions(base: &[u8], mine: &[u8], theirs: &[u8]) -> Result<Vec<Region>> {
    let (mut ours, mut others) = (Side::new(base, mine)?, Side::new(base, theirs)?);
    let mut regions = Vec::new();
    while let Some(from) = [ours.next_start(), others.next_start()]
        .into_iter()
        .flatten()
        .min()
    {
        let (at, theirs_at) = (ours.line(from), others.line(from));
        let (mut is_ours, mut is_theirs) = (false, false);
        let mut to = from;
        loop {
            if let Some(end) = ours.take(to) {
                is_ours = true;
                to = to.max(end);
            } else if let Some(end) = others.take(to) {
                is_theirs = true;
                to = to.max(end);
            } else {
                break;
            }
        }
        regions.push(Region {
            base: from..to,
            mine: at..ours.line(to),
            theirs: theirs_at..others.line(to),
            by: match (is_ours, is_theirs) {
                (true, true) => By::Both,
                (true, false) => By::Mine,
                _ => By::Theirs,
            },
        });
    }
    Ok(regions)
}

/// One side of a merge, read from top to bottom.
struct Side {
    changes: Peekable<vec::IntoIter<(Range<usize>, Range<usize>)>>,
    /// Where the last change it took ends, in the base and here: from there to its
    /// next change, both have the same lines.
    same_from: (usize, usize),
}

impl Side {
    fn new(base: &[u8], side: &[u8]) -> Result<Self> {
        Ok(Self {
            changes: line_hunks(base, side)?.into_iter().peekable(),
            same_from: (0, 0),
        })
    }

    /// The line of the base where its next change starts.
    fn next_start(&mut self) -> Option<usize> {
        self.changes.peek().map(|(old, _)| old.start)
    }

    /// Takes its next change if that starts at line `to` of the base or before,
    /// and says where in the base it ends.
    fn take(&mut self, to: usize) -> Option<usize> {
        let (old, new) = self.changes.next_if(|(old, _)| old.start <= to)?;
        self.same_from = (old.end, new.end);
        Some(old.end)
    }

    /// Where line `at` of the base is here: a line before its next change.
    fn line(&self, at: usize) -> usize {
        let (base, here) = self.same_from;
        here + at - base
    }
}

/// `mine` with the changes from `base` to `other` made in it too, or `None` if
/// they overlap its own. Unlike in `parts`, changes may touch: a paragraph can
/// come back above one that was edited. What `mine` already has isn't repeated.
pub fn also(base: &str, mine: &str, other: &str) -> Result<Option<String>> {
    let closed = Closed::new(base, mine, other);
    let text = also_closed(&closed.base, &closed.mine, &closed.other)?;
    Ok(text.map(|text| closed.reopen(text)))
}

/// The same, with clashes for the changes that do overlap.
pub fn also_or_clash(base: &str, mine: &str, other: &str) -> Result<Vec<Part>> {
    let closed = Closed::new(base, mine, other);
    let (base, mine, other) = (&*closed.base, &*closed.mine, &*closed.other);
    let clear = only_beside(base, mine, other)?;
    let mut parts = match also_closed(base, mine, &clear)? {
        Some(mine) => parts(Some(&clear), &mine, other)?,
        None => parts(Some(base), mine, other)?,
    };
    if let Some(Part::Agreed { text }) = parts.last_mut() {
        *text = closed.reopen(std::mem::take(text));
    }
    Ok(parts)
}

/// Texts that all end in a line break.
struct Closed {
    base: String,
    mine: String,
    other: String,
    ending: &'static str,
    stays_open: bool,
}

impl Closed {
    fn new(base: &str, mine: &str, other: &str) -> Self {
        // A last line is the same line with and without a line break, which one gets
        // when another is added below it.
        let is_crlf = [base, mine, other].iter().any(|text| text.contains("\r\n"));
        let ending = if is_crlf { "\r\n" } else { "\n" };
        let is_open = |text: &str| !text.is_empty() && !text.ends_with('\n');
        let close = |text: &str| format!("{text}{}", if is_open(text) { ending } else { "" });
        let is_same_end =
            is_open(base) == is_open(mine) && base.lines().last() == mine.lines().last();
        let stays_open = is_open(if is_same_end { other } else { mine });
        Self {
            base: close(base),
            mine: close(mine),
            other: close(other),
            ending,
            stays_open,
        }
    }

    fn reopen(&self, mut text: String) -> String {
        if self.stays_open && text.ends_with(self.ending) {
            text.truncate(text.len() - self.ending.len());
        }
        text
    }
}

/// Lines of a text, and what a changed version has in their place.
struct Edit<'a> {
    at: Range<usize>,
    new: Vec<&'a str>,
}

impl Edit<'_> {
    fn overlaps(&self, other: &Self) -> bool {
        (self.at.start < other.at.end && other.at.start < self.at.end) || self.at == other.at
    }

    /// Whether making this one also makes `other`: they are the same, or what
    /// `other` only adds is at either end of what this one puts there.
    fn includes(&self, other: &Self) -> bool {
        (self.at == other.at && self.new == other.new)
            || (other.at.is_empty()
                && ((self.at.start == other.at.start && self.new.starts_with(&other.new))
                    || (self.at.end == other.at.end && self.new.ends_with(&other.new))))
    }
}

fn edits<'a>(old: &str, new: &'a str) -> Result<Vec<Edit<'a>>> {
    let changes = changes(old, new)?.into_iter();
    let new = lines(new);
    let edits = changes.map(|(at, by)| Edit {
        at,
        new: new[by].to_vec(),
    });
    Ok(edits.collect())
}

/// `base` with these edits, from top to bottom, made in it.
fn edited(base: &str, edits: &[Edit]) -> String {
    let base = lines(base);
    let mut kept: Vec<&str> = Vec::new();
    let mut done = 0;
    for edit in edits {
        kept.extend(&base[done..edit.at.start]);
        kept.extend(&edit.new);
        done = edit.at.end;
    }
    kept.extend(&base[done..]);
    kept.concat()
}

/// `base` with only those changes to `other` that don't overlap those to `mine`.
fn only_beside(base: &str, mine: &str, other: &str) -> Result<String> {
    let (ours, mut others) = (edits(base, mine)?, edits(base, other)?);
    others.retain(|other| !ours.iter().any(|our| our.overlaps(other)));
    Ok(edited(base, &others))
}

fn also_closed(base: &str, mine: &str, other: &str) -> Result<Option<String>> {
    let (mut all, mut others) = (edits(base, mine)?, edits(base, other)?);
    others.retain(|other| !all.iter().any(|our| our.includes(other)));
    if others
        .iter()
        .any(|other| all.iter().any(|our| our.overlaps(other)))
    {
        return Ok(None);
    }
    all.extend(others);
    all.sort_by_key(|edit| (edit.at.start, edit.at.end));
    Ok(Some(edited(base, &all)))
}

/// What was the last line may not end in a line break, and gets one if lines follow.
pub fn join(lines: &[&str]) -> String {
    let mut text = String::new();
    for line in lines {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(line);
    }
    text
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn only_changes_that_overlap_clash() {
        let agreed = |text: &str| Part::Agreed { text: text.into() };
        let clash = Part::Clash {
            mine: "1\n".into(),
            theirs: "i\n".into(),
            at: 0,
            theirs_at: 0,
        };
        // The second change is right above one of `mine`.
        let parts = also_or_clash("a\nb\nc\nd", "1\nb\nc\nD", "i\nb\nC\nd").unwrap();
        assert_eq!(parts, [clash, agreed("b\nC\nD")]);
    }

    #[test]
    fn changes_are_made_beside_others_but_not_over_them() {
        let also = |base, mine, other| also(base, mine, other).unwrap();
        let some = |text: &str| Some(text.to_owned());
        // A line comes back above, and below, one that was edited.
        assert_eq!(also("a\nc\n", "a\nC\n", "a\nb\nc\n"), some("a\nb\nC\n"));
        assert_eq!(also("a\nc\n", "A\nc\n", "a\nb\nc\n"), some("A\nb\nc\n"));
        // It's there already.
        assert_eq!(also("a\nc\n", "a\nb\nC\n", "a\nb\nc\n"), some("a\nb\nC\n"));
        assert_eq!(also("a\nc\n", "a\nb\nc\n", "a\nb\nc\n"), some("a\nb\nc\n"));
        // After a last line without a line break.
        assert_eq!(also("a", "a", "a\nb"), some("a\nb"));
        assert_eq!(also("x\na", "X\na", "x\na\nb"), some("X\na\nb"));
        // One was added below it, or the line break itself was.
        assert_eq!(also("b", "b\nc", "a"), some("a\nc"));
        assert_eq!(also("b", "b\nc\n", "a"), some("a\nc\n"));
        assert_eq!(also("x\r\nb", "x\r\nb\r\nc", "x\r\na"), some("x\r\na\r\nc"));
        assert_eq!(also("x\nb\n", "X\nb\n", "x\na"), some("X\na"));
        // The same line, a line in the middle of what goes, and two in one place.
        assert_eq!(also("a\nb\n", "a\nB\n", "a\nx\n"), None);
        assert_eq!(also("a\nb\nc\nd\n", "a\nb\nx\nc\nd\n", "a\nd\n"), None);
        assert_eq!(also("a\nc\n", "a\nx\nc\n", "a\nb\nc\n"), None);
    }

    fn agreed(text: &str) -> Part {
        Part::Agreed { text: text.into() }
    }

    fn clash(mine: &str, theirs: &str, at: usize, theirs_at: usize) -> Part {
        let (mine, theirs) = (mine.into(), theirs.into());
        Part::Clash {
            mine,
            theirs,
            at,
            theirs_at,
        }
    }

    fn cut(base: &str, mine: &str, theirs: &str) -> Vec<Part> {
        parts(Some(base), mine, theirs).unwrap()
    }

    /// The file with this session's side of every clash, and with the other's.
    fn picks(parts: &[Part]) -> (String, String) {
        let pick = |is_mine: bool| {
            let texts = parts.iter().map(|part| match part {
                Part::Agreed { text } => text.as_str(),
                Part::Clash { mine, theirs, .. } => [theirs, mine][usize::from(is_mine)],
            });
            texts.collect()
        };
        (pick(true), pick(false))
    }

    #[test]
    fn edits_to_neighboring_lines_are_one_clash_as_in_git() {
        let (mine, theirs) = ("My heading\nCaption\n", "Heading\nNew caption\n");
        assert_eq!(
            cut("Heading\nCaption\n", mine, theirs),
            [clash(mine, theirs, 0, 0)]
        );
    }

    #[test]
    fn lines_both_sides_have_at_the_ends_of_a_clash_are_agreed() {
        assert_eq!(
            cut("a\nb\nc\n", "new\nmine\nend\n", "new\ntheirs\nmore\nend\n"),
            [
                agreed("new\n"),
                clash("mine\n", "theirs\nmore\n", 1, 1),
                agreed("end\n")
            ]
        );
    }

    #[test]
    fn an_edit_to_a_line_the_other_side_added_a_copy_of_is_a_clash() {
        let (mine, theirs) = ("Y\nC\nB\n", "B\nA\nB\nX\nB\nY\n");
        let cut = cut("B\nC\nB\n", mine, theirs);
        assert!(cut.iter().any(|part| matches!(part, Part::Clash { .. })));
    }

    #[test]
    fn a_repeated_line_added_where_the_other_side_added_one_is_a_clash() {
        assert_eq!(
            cut("A\nB\nC\n", "A\nA\nB\n", "A\nX\nB\n"),
            [agreed("A\n"), clash("A\n", "X\n", 1, 1), agreed("B\n")]
        );
    }

    #[test]
    fn an_edit_between_two_rewritten_sections_is_kept() {
        let section =
            |name: &str| -> String { (0..550).map(|i| format!("{name} {i}\n")).collect() };
        let file =
            |first: &str, middle: &str, last: &str| format!("{first}same\n{middle}\nsame\n{last}");
        let base = file(&section("one"), "between", &section("two"));
        let mine = file(&section("my one"), "between", &section("my two"));
        let theirs = base
            .replacen("one 0\n", "their first\n", 1)
            .replace("between", "changed")
            .replace("two 549\n", "their last\n");
        let cut = cut(&base, &mine, &theirs);
        let clashes = cut.iter().filter(|p| matches!(p, Part::Clash { .. }));
        assert_eq!(clashes.count(), 2);
        assert_eq!(picks(&cut).0, mine.replace("between", "changed"));
    }

    #[test]
    fn a_long_file_with_many_repeated_rows_is_cut_up_quickly() {
        let rows = "missing,0\n".repeat(150_000);
        let file = |heading: &str, caption: &str| format!("{heading}\n{rows}{caption}\n");
        let started = Instant::now();
        let cut = cut(
            &file("Heading", "Caption"),
            &file("My heading", "New caption"),
            &file("Their heading", "New caption"),
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        let rest = agreed(&format!("{rows}New caption\n"));
        // Not `assert_eq`, which would print the whole file.
        assert!(cut == [clash("My heading\n", "Their heading\n", 0, 0), rest]);
    }

    #[test]
    fn without_a_base_every_difference_is_a_clash() {
        let cut = parts(None, "a\nmine\nb\n", "a\nb\nmore\n").unwrap();
        let (mine, more) = (clash("mine\n", "", 1, 1), clash("", "more\n", 3, 2));
        assert_eq!(cut, [agreed("a\n"), mine, agreed("b\n"), more]);
    }

    /// A clash is found wherever Git finds one, and what merges by itself merges the same.
    #[test]
    fn random_edits_merge_as_git_merges_them() {
        let mut seed = 1_u64;
        let mut below = |n: u64| {
            seed = seed * 48_271 % 2_147_483_647;
            seed % n
        };
        let mut clean = 0;
        for _ in 0..2_000 {
            let letters = 2 + below(8);
            let count = below(14);
            let base: Vec<String> = (0..count)
                .map(|_| format!("{}\n", below(letters)))
                .collect();
            let mut edited = || {
                let mut side = base.clone();
                for _ in 0..below(4) {
                    let from = below(side.len() as u64 + 1) as usize;
                    let to = side.len().min(from + below(3) as usize);
                    let added = below(3);
                    let new: Vec<_> = (0..added)
                        .map(|_| format!("{}\n", below(letters + 2)))
                        .collect();
                    side.splice(from..to, new);
                }
                side.concat()
            };
            let (mine, theirs) = (edited(), edited());
            let base = base.concat();
            let cut = cut(&base, &mine, &theirs);
            let clashes = cut.iter().any(|part| matches!(part, Part::Clash { .. }));
            let merged = git_merge(&base, &mine, &theirs);
            assert_eq!(clashes, merged.is_none());
            for part in &cut {
                if let Part::Clash {
                    mine: text,
                    theirs: other,
                    at,
                    theirs_at,
                } = part
                {
                    let is_at = |file: &str, at: usize, text: &str| {
                        lines(file)[at..].concat().starts_with(text)
                    };
                    assert!(is_at(&mine, *at, text) && is_at(&theirs, *theirs_at, other));
                }
            }
            if let Some(merged) = merged {
                clean += 1;
                assert_eq!(
                    picks(&cut),
                    (merged.clone(), merged),
                    "{base:?} {mine:?} {theirs:?}"
                );
            }
            assert_eq!(picks(&self::cut(&base, &mine, &base)).0, mine);
            assert_eq!(picks(&self::cut(&base, &base, &theirs)).1, theirs);
        }
        assert!(clean > 400);
    }

    /// What Git makes of a file, or `None` if it finds a conflict.
    fn git_merge(base: &str, mine: &str, theirs: &str) -> Option<String> {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init_bare(dir.path()).unwrap();
        let tree = |text: &str| {
            let mut tree = repo.treebuilder(None).unwrap();
            let blob = repo.blob(text.as_bytes()).unwrap();
            tree.insert("a", blob, 0o100_644).unwrap();
            repo.find_tree(tree.write().unwrap()).unwrap()
        };
        let merged = repo
            .merge_trees(&tree(base), &tree(mine), &tree(theirs), None)
            .unwrap();
        let entry = merged.get_path(std::path::Path::new("a"), 0)?;
        let blob = repo.find_blob(entry.id).unwrap();
        Some(String::from_utf8(blob.content().to_vec()).unwrap())
    }
}
