//! Cuts a file changed on both sides into what merges by itself and what
//! clashes, from the same line diffs and by the same rule as Git's own merge.

use anyhow::Result;
use git2::{DiffOptions, Patch};
use serde::Serialize;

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
    },
}

/// Lines `from` to `to` of one text are lines `new_from` to `new_to` of another.
struct Change {
    from: usize,
    to: usize,
    new_from: usize,
    new_to: usize,
}

fn changes(old: &str, new: &str) -> Result<Vec<Change>> {
    let mut options = DiffOptions::new();
    options.context_lines(0).interhunk_lines(0).force_text(true);
    let (old, new) = (old.as_bytes(), new.as_bytes());
    let patch = Patch::from_buffers(old, None, new, None, Some(&mut options))?;
    // Lines are counted from 1, and an empty range is given by the line before it.
    let range = |start: u32, lines: u32| {
        let from = start as usize - usize::from(lines > 0);
        (from, from + lines as usize)
    };
    (0..patch.num_hunks())
        .map(|i| {
            let (hunk, _) = patch.hunk(i)?;
            let (from, to) = range(hunk.old_start(), hunk.old_lines());
            let (new_from, new_to) = range(hunk.new_start(), hunk.new_lines());
            Ok(Change {
                from,
                to,
                new_from,
                new_to,
            })
        })
        .collect()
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

    fn clash(&mut self, mine: &[&str], theirs: &[&str], at: usize) {
        let (mine, theirs) = (mine.concat(), theirs.concat());
        self.0.push(Part::Clash { mine, theirs, at });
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
    for change in changes {
        parts.agree(&mine[done..change.from]);
        let theirs = &theirs[change.new_from..change.new_to];
        parts.clash(&mine[change.from..change.to], theirs, change.from);
        done = change.to;
    }
    parts.agree(&mine[done..]);
    Ok(())
}

/// Changes that overlap or touch are one clash, unless both sides made the same.
fn merge(parts: &mut Parts, base: &str, mine: &str, theirs: &str) -> Result<()> {
    let mut ours = changes(base, mine)?.into_iter().peekable();
    let mut others = changes(base, theirs)?.into_iter().peekable();
    let (base, mine, theirs) = (lines(base), lines(mine), lines(theirs));
    // How far each version is done.
    let (mut base_done, mut mine_done, mut theirs_done) = (0, 0, 0);
    loop {
        let starts = [ours.peek(), others.peek()];
        let Some(from) = starts.into_iter().flatten().map(|c| c.from).min() else {
            break;
        };
        parts.agree(&base[base_done..from]);
        let mine_from = mine_done + from - base_done;
        let theirs_from = theirs_done + from - base_done;
        let mut to = from;
        let (mut last_ours, mut last_other) = (None, None);
        loop {
            if let Some(change) = ours.next_if(|c| c.from <= to) {
                to = to.max(change.to);
                last_ours = Some(change);
            } else if let Some(change) = others.next_if(|c| c.from <= to) {
                to = to.max(change.to);
                last_other = Some(change);
            } else {
                break;
            }
        }
        // After its last change, a side has the same lines as `base`.
        let end = |last: &Option<Change>, start: usize| match last {
            Some(change) => change.new_to + to - change.to,
            None => start + to - from,
        };
        mine_done = end(&last_ours, mine_from);
        theirs_done = end(&last_other, theirs_from);
        base_done = to;
        let ours = &mine[mine_from..mine_done];
        let others = &theirs[theirs_from..theirs_done];
        if last_ours.is_none() {
            parts.agree(others);
        } else if last_other.is_none() || ours == others {
            parts.agree(ours);
        } else {
            narrow(parts, &base[from..to], ours, others, mine_from)?;
        }
    }
    parts.agree(&base[base_done..]);
    Ok(())
}

/// Takes the lines at either end of a clash that only one side changed, or
/// both the same way: they aren't in doubt, though they touch lines that are.
/// Only if neither side added or removed lines, as otherwise there's no
/// telling which line became which.
fn narrow<'a>(
    parts: &mut Parts,
    base: &[&'a str],
    mine: &[&'a str],
    theirs: &[&'a str],
    at: usize,
) -> Result<()> {
    let keeps_lines = |side: &[&str]| -> Result<bool> {
        let changes = changes(&base.concat(), &side.concat())?;
        Ok(changes
            .iter()
            .all(|c| c.to - c.from == c.new_to - c.new_from))
    };
    if !keeps_lines(mine)? || !keeps_lines(theirs)? {
        parts.clash(mine, theirs, at);
        return Ok(());
    }
    let settled: Vec<Option<&'a str>> = (0..base.len())
        .map(|i| match (mine[i], theirs[i]) {
            (mine, theirs) if mine == theirs || mine == base[i] => Some(theirs),
            (mine, theirs) if theirs == base[i] => Some(mine),
            _ => None,
        })
        .collect();
    let start = settled.iter().take_while(|line| line.is_some()).count();
    let after = settled[start..].iter().rev();
    let end = settled.len() - after.take_while(|line| line.is_some()).count();
    let agreed = |lines: &[Option<&'a str>]| lines.iter().flatten().copied().collect::<Vec<_>>();
    parts.agree(&agreed(&settled[..start]));
    if start < end {
        parts.clash(&mine[start..end], &theirs[start..end], at + start);
    }
    parts.agree(&agreed(&settled[end..]));
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    fn agreed(text: &str) -> Part {
        Part::Agreed { text: text.into() }
    }

    fn clash(mine: &str, theirs: &str, at: usize) -> Part {
        let (mine, theirs) = (mine.into(), theirs.into());
        Part::Clash { mine, theirs, at }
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
    fn a_line_only_one_side_changed_is_kept_though_it_touches_a_clash() {
        let cut = cut(
            "Heading\nCaption\n",
            "My heading\nCaption\n",
            "Their heading\nNew caption\n",
        );
        let heading = clash("My heading\n", "Their heading\n", 0);
        assert_eq!(cut, [heading, agreed("New caption\n")]);
    }

    #[test]
    fn lines_that_cannot_be_paired_up_stay_in_the_clash() {
        assert_eq!(cut("A\nB\n", "X\nB\n", "C\n"), [clash("X\nB\n", "C\n", 0)]);
        // As many were added as removed, which doesn't make them the same lines.
        let (mine, theirs) = ("A\nM\nC\n", "X\nM\nB\n");
        let cut = cut("A\nB\nC\n", mine, theirs);
        assert_eq!(picks(&cut), (mine.into(), theirs.into()));
    }

    #[test]
    fn a_repeated_line_added_where_the_other_side_added_one_is_a_clash() {
        assert_eq!(
            cut("A\nB\nC\n", "A\nA\nB\n", "A\nX\nB\n"),
            [agreed("A\n"), clash("A\n", "X\n", 1), agreed("B\n")]
        );
    }

    #[test]
    fn an_edit_between_two_rewritten_sections_is_kept() {
        let section =
            |name: &str| -> String { (0..550).map(|i| format!("{name} {i}\n")).collect() };
        let file = |first: &str, middle: &str, last: &str| format!("{first}same\n{middle}\n{last}");
        let base = file(&section("one"), "between", &section("two"));
        let mine = file(&section("my one"), "between", &section("my two"));
        let theirs = base
            .replacen("one 0\n", "their first\n", 1)
            .replace("between", "changed")
            .replace("two 549\n", "their last\n");
        let cut = cut(&base, &mine, &theirs);
        assert_eq!(cut[0], clash("my one 0\n", "their first\n", 0));
        assert_eq!(cut[2], clash("my two 549\n", "their last\n", 1101));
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
        assert!(cut == [clash("My heading\n", "Their heading\n", 0), rest]);
    }

    #[test]
    fn without_a_base_every_difference_is_a_clash() {
        let cut = parts(None, "a\nmine\nb\n", "a\nb\nmore\n").unwrap();
        let (mine, more) = (clash("mine\n", "", 1), clash("", "more\n", 3));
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
        for _ in 0..5_000 {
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
            if let Some(merged) = git_merge(&base, &mine, &theirs) {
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
        assert!(clean > 1_000);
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
