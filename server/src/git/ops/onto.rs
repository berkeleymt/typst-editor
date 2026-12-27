//! Moving the open commit onto main: main's commit, the base the open commit is
//! compared against and the open commit's own files go in, and a new base and
//! open commit come out. A conflict is where the new base differs from main, so
//! nothing about it is recorded anywhere else.

#[cfg(test)]
mod cases;
#[cfg(test)]
mod tests;

use std::collections::BTreeSet;

use anyhow::{Result, bail};
use git2::Repository;

use super::file_ids::{FileIds, Names};
use super::likeness::{Files, Likeness, Moves, is_same_kind, stays};
use super::{Entry, changed_lines, folders_of, line_hunks, lines};

/// The open commit after moving onto main.
#[derive(Debug)]
pub struct Moved {
    /// Main's files, except that what clashes is as it was before main changed it.
    pub base: Files,
    pub ours: Files,
    pub clashes: Vec<Clash>,
    /// Which of them is which.
    pub ids: FileIds,
}

/// One conflict: where the file, or folder, is in the base and on each side.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Clash {
    pub base: Option<String>,
    pub sides: ClashSides,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum ClashSides {
    Both { main: String, ours: String },
    MainDeleted { ours: String },
    WeDeleted { main: String },
}

impl Clash {
    pub fn main(&self) -> Option<&str> {
        match &self.sides {
            ClashSides::Both { main, .. } | ClashSides::WeDeleted { main } => Some(main),
            ClashSides::MainDeleted { .. } => None,
        }
    }

    pub fn ours(&self) -> Option<&str> {
        match &self.sides {
            ClashSides::Both { ours, .. } | ClashSides::MainDeleted { ours } => Some(ours),
            ClashSides::WeDeleted { .. } => None,
        }
    }

    /// Where it is listed: at our file, or main's if we have none.
    pub fn path(&self) -> &str {
        match &self.sides {
            ClashSides::Both { ours, .. } | ClashSides::MainDeleted { ours } => ours,
            ClashSides::WeDeleted { main } => main,
        }
    }

    /// Every name it has on a side.
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        let names = [self.base.as_deref(), self.main(), self.ours()];
        names.into_iter().flatten()
    }

    fn new(base: Option<&str>, main: Option<&str>, ours: Option<&str>) -> Result<Self> {
        let sides = match (main.map(str::to_owned), ours.map(str::to_owned)) {
            (Some(main), Some(ours)) => ClashSides::Both { main, ours },
            (None, Some(ours)) => ClashSides::MainDeleted { ours },
            (Some(main), None) => ClashSides::WeDeleted { main },
            (None, None) => bail!("a conflict at {base:?} with nothing on either side"),
        };
        Ok(Self {
            base: base.map(str::to_owned),
            sides,
        })
    }
}

/// The conflicts of an open commit that is on `main` already.
pub fn clashes(
    repo: &Repository,
    base: &Files,
    main: &Files,
    ours: &Files,
    ids: &FileIds,
) -> Result<Vec<Clash>> {
    let likeness = Likeness::new(repo);
    Ok(Step::take(&likeness, base, main, ours, ids)?.clashes)
}

/// Moves the open commit onto `main`. What we renamed is told by the `ids` of the
/// files of `base` and `ours`, and what main renamed by what is in it. With the
/// main commit it is already on, this only drops what is no longer a change or a
/// conflict.
pub fn move_onto(
    repo: &Repository,
    base: &Files,
    main: &Files,
    ours: &Files,
    ids: &FileIds,
) -> Result<Moved> {
    let likeness = Likeness::new(repo);
    let mut moved = Step::take(&likeness, base, main, ours, ids)?;
    // What followed main can end another clash, so again until nothing changes.
    for _ in 0..8 {
        let next = Step::take(&likeness, &moved.base, main, &moved.ours, &moved.ids)?;
        let is_done = next.base == moved.base && next.ours == moved.ours;
        moved = next;
        if is_done {
            return Ok(moved);
        }
    }
    bail!("moving onto main doesn't settle")
}

struct Step<'a> {
    likeness: &'a Likeness<'a>,
    base: &'a Files,
    main: &'a Files,
    ours: &'a Files,
    ids: &'a FileIds,
    main_moved: Moves<'a>,
    we_moved: Moves<'a>,
    /// Paths that hold a file on one side and a folder on the other. All that
    /// is at or inside one is a single thing to merge.
    mixed: Vec<&'a str>,
    /// The paths of files merged under more than one name.
    merged: Paths<'a>,
    result: Moved,
}

#[derive(Default)]
struct Paths<'a> {
    base: BTreeSet<&'a str>,
    main: BTreeSet<&'a str>,
    ours: BTreeSet<&'a str>,
}

impl<'a> Step<'a> {
    fn take(
        likeness: &'a Likeness,
        base: &'a Files,
        main: &'a Files,
        ours: &'a Files,
        ids: &'a FileIds,
    ) -> Result<Moved> {
        let we_moved: Moves = ids
            .iter()
            .filter_map(|(_, names)| names.renamed())
            .collect();
        let changed = base
            .keys()
            .filter(|p| ours.get(*p) != base.get(*p) || we_moved.contains_key(p.as_str()));
        let changed: BTreeSet<&str> = changed.map(String::as_str).collect();
        let mut step = Step {
            likeness,
            base,
            main,
            ours,
            ids,
            main_moved: likeness.moves(base, main, &changed)?,
            we_moved,
            mixed: Vec::new(),
            merged: Paths::default(),
            result: Moved {
                base: Files::new(),
                ours: Files::new(),
                clashes: Vec::new(),
                ids: ids.clone(),
            },
        };
        step.merge_mixed()?;
        step.merge_moved()?;
        step.merge_the_rest()?;
        step.follow_unchanged(&changed)?;
        step.result.clashes.sort();
        step.result.ids = step
            .result
            .ids
            .matched(&step.result.base, &step.result.ours);
        Ok(step.result)
    }

    /// Files on one side where the other has a folder.
    fn merge_mixed(&mut self) -> Result<()> {
        let paths: BTreeSet<&String> = self.main.keys().chain(self.ours.keys()).collect();
        for path in paths {
            let is_mixed = (self.main.contains_key(path) && has_folder(self.ours, path))
                || (self.ours.contains_key(path) && has_folder(self.main, path));
            if is_mixed && !self.mixed.iter().any(|outer| is_inside(path, outer)) {
                self.mixed.push(path);
            }
        }
        // Also where we moved a file away, and main put a folder at its old
        // name or a file at the name of a folder it was in.
        for path in self.we_moved.keys() {
            let at = if has_folder(self.main, path) {
                Some(*path)
            } else {
                folders_of(path).find(|folder| self.main.contains_key(*folder))
            };
            if let Some(at) = at
                && is_free(self.ours, at)
                && !self.mixed.iter().any(|m| overlaps(m, at))
            {
                self.mixed.push(at);
            }
        }
        for path in &self.mixed {
            let main = at_or_inside(self.main, path);
            let (mut base, mut ours) =
                (at_or_inside(self.base, path), at_or_inside(self.ours, path));
            if base == ours || (ours == main && !ours.is_empty()) {
                (base, ours) = (main.clone(), main.clone());
            }
            if base != main {
                let named = |files: &Files| (!files.is_empty()).then_some(*path);
                let clash = Clash::new(named(&base), named(&main), named(&ours))?;
                self.result.clashes.push(clash);
            }
            self.result.base.extend(base);
            self.result.ours.extend(ours);
        }
        Ok(())
    }

    fn is_mixed(&self, path: &str) -> bool {
        let mut mixed = self.mixed.iter();
        mixed.any(|m| path == *m || is_inside(path, m))
    }

    /// Files that main or we moved. A name merges like a line of text: only one
    /// side changing it is no clash.
    fn merge_moved(&mut self) -> Result<()> {
        let moved: BTreeSet<&str> = self
            .main_moved
            .keys()
            .chain(self.we_moved.keys())
            .copied()
            .collect();
        for path in moved {
            self.merge_moved_file(path)?;
        }
        Ok(())
    }

    fn merge_moved_file(&mut self, path: &'a str) -> Result<()> {
        let now = |moves: &Moves<'a>, side: &Files| {
            let stays = stays(self.base, side, path).then_some(path);
            moves.get(path).copied().or(stays)
        };
        let main_at = now(&self.main_moved, self.main);
        let ours_at = now(&self.we_moved, self.ours).filter(|at| self.is_ours(path, at));
        let names = [Some(path), main_at, ours_at];
        if names.into_iter().flatten().any(|name| self.is_mixed(name)) {
            return Ok(());
        }
        // Where the other side has something of its own at the new name, it is a
        // deleted and an added file instead. What it has from the base makes room.
        let has_room = |side: &Files, at: &str| {
            is_free(side, at) || (side.contains_key(at) && side.get(at) == self.base.get(at))
        };
        let is_blocked = |to: Option<&str>, other: Option<&str>, side: &Files| {
            to.is_some_and(|to| to != path && other != Some(to) && !has_room(side, to))
        };
        if is_blocked(main_at, ours_at, self.ours) || is_blocked(ours_at, main_at, self.main) {
            return Ok(());
        }
        let was = self.base[path];
        if main_at == Some(path)
            && ours_at != Some(path)
            && self.is_replaced(was, self.main[path])?
        {
            return Ok(());
        }
        let is_clash = match (main_at, ours_at) {
            (Some(main), Some(ours)) => main != path && ours != path && main != ours,
            _ => true,
        };
        // Main moved it, and we put another file at its name: that isn't to follow.
        let is_clash = is_clash
            || (main_at != Some(path) && ours_at == Some(path) && !self.is_ours(path, path));
        // The base keeps the old name in a clash, so main can't have another file there.
        if is_clash && main_at != Some(path) && !is_free(self.main, path) {
            return Ok(());
        }
        let main = main_at.map(|at| self.main[at]);
        let ours = ours_at.map(|at| self.ours[at]);
        let is_same_file = (self.main_moved.contains_key(path)
            || self.likeness.is_itself(self.base, self.main, path)?)
            && ours_at.is_some();
        let (new_base, new_ours) = if is_clash && (main.is_none() || ours.is_none()) {
            (Some(was), ours)
        } else {
            self.merge_file(Some(was), main, ours, is_same_file)?
        };
        let (new_base_at, new_ours_at) = if is_clash {
            (Some(path), ours_at)
        } else if ours_at == Some(path) {
            (main_at, main_at)
        } else {
            (main_at, ours_at)
        };
        if let Some(id) = self.ids.from(path) {
            let named = |at: Option<&str>, entry: Option<Entry>| {
                at.filter(|_| entry.is_some()).map(str::to_owned)
            };
            let base = named(new_base_at, new_base);
            let path = named(new_ours_at, new_ours);
            self.result.ids.set(id, Names { base, path });
        }
        if is_clash || new_base != main {
            let clash = Clash::new(new_base_at, main_at, new_ours_at)?;
            self.result.clashes.push(clash);
        }
        if let (Some(at), Some(entry)) = (new_base_at, new_base) {
            put(&mut self.result.base, at, entry)?;
        }
        if let (Some(at), Some(entry)) = (new_ours_at, new_ours) {
            put(&mut self.result.ours, at, entry)?;
        }
        self.merged.base.insert(path);
        self.merged.main.extend(main_at);
        self.merged.ours.extend(ours_at);
        Ok(())
    }

    /// Whether the base's file at `path` is our file `at`.
    fn is_ours(&self, path: &str, at: &str) -> bool {
        let id = self.ids.from(path);
        id.is_some() && self.ids.at(at) == id
    }

    /// Whether what main has at a file's old name is mostly something else. An
    /// image there is always the same image.
    fn is_replaced(&self, was: Entry, is: Entry) -> Result<bool> {
        let any_text = self.likeness.is_text(was)? || self.likeness.is_text(is)?;
        Ok(any_text && self.likeness.of(was, is)? < 0.5)
    }

    /// Files that have the same name on every side that has them.
    fn merge_the_rest(&mut self) -> Result<()> {
        let paths: BTreeSet<&str> = [self.base, self.main, self.ours]
            .into_iter()
            .flat_map(|files| files.keys().map(String::as_str))
            .collect();
        for path in paths {
            if self.is_mixed(path) {
                continue;
            }
            let left = |files: &Files, merged: &BTreeSet<&str>| {
                files.get(path).copied().filter(|_| !merged.contains(path))
            };
            let base = left(self.base, &self.merged.base);
            let main = left(self.main, &self.merged.main);
            let ours = left(self.ours, &self.merged.ours);
            let (new_base, new_ours) = if base == ours || base == main || ours == main {
                self.merge_file(base, main, ours, true)?
            } else if self.likeness.is_itself(self.base, self.main, path)? {
                self.merge_file(base, main, ours, self.is_ours(path, path))?
            } else if main.is_some() && ours.is_some() {
                // Main put another file at this name, so the two have no base. The
                // base itself has to say so: once the other files have followed
                // main, nothing else shows it.
                self.merge_file(None, main, ours, false)?
            } else {
                self.merge_file(base, main, ours, false)?
            };
            if new_base != main {
                let named = |entry: Option<Entry>| entry.map(|_| path);
                let clash = Clash::new(named(new_base), named(main), named(new_ours))?;
                self.result.clashes.push(clash);
            }
            if let Some(entry) = new_base {
                put(&mut self.result.base, path, entry)?;
            }
            if let Some(entry) = new_ours {
                put(&mut self.result.ours, path, entry)?;
            }
        }
        Ok(())
    }

    /// Merges one file into its new `(base, ours)`; the base is main's where
    /// nothing clashes. Only what `is_same_file` on both sides is merged by line.
    fn merge_file(
        &self,
        base: Option<Entry>,
        main: Option<Entry>,
        ours: Option<Entry>,
        is_same_file: bool,
    ) -> Result<(Option<Entry>, Option<Entry>)> {
        if ours == main || base == ours {
            return Ok((main, main));
        }
        if base == main {
            return Ok((main, ours));
        }
        // Both added it, and only whether it can run differs.
        if let (None, Some(main), Some(ours)) = (base, main, ours)
            && main.0 == ours.0
            && is_same_kind(main, ours)
        {
            return Ok((Some(main), Some(main)));
        }
        // Only one file that both changed is put together.
        let (true, Some(was), Some(main), Some(mine)) = (is_same_file, base, main, ours) else {
            return Ok((base, ours));
        };
        // What the file holds and whether it can run are changes of their own.
        let mode = if mine.1 == was.1 { main.1 } else { mine.1 };
        if is_same_kind(was, main)
            && is_same_kind(was, mine)
            && (mine.0 == main.0 || mine.0 == was.0 || main.0 == was.0)
        {
            let content = if mine.0 == was.0 { main.0 } else { mine.0 };
            return Ok((Some(main), Some((content, mode))));
        }
        if let Some(base_text) = self.likeness.text(was)?
            && let Some(main_text) = self.likeness.text(main)?
            && let Some(our_text) = self.likeness.text(mine)?
        {
            let (new_base, new_ours) = merge_lines(&base_text, &main_text, &our_text)?;
            let repo = self.likeness.repo;
            let new_ours = (repo.blob(&new_ours)?, mode);
            if new_ours == main {
                return Ok((Some(main), Some(main)));
            }
            return Ok((Some((repo.blob(&new_base)?, main.1)), Some(new_ours)));
        }
        Ok((base, ours))
    }

    /// A file that we didn't change is main's file whatever happened to it, so only
    /// what main calls it is looked up. Doing that while merging would hide
    /// conflicts.
    fn follow_unchanged(&mut self, changed: &BTreeSet<&str>) -> Result<()> {
        let gone = self
            .base
            .keys()
            .map(String::as_str)
            .filter(|path| !changed.contains(path) && !stays(self.base, self.main, path));
        let gone: BTreeSet<&str> = gone.collect();
        for (from, to) in self.likeness.moves(self.base, self.main, &gone)? {
            // Kept with others in a folder that main has a file for.
            if self.result.ours.contains_key(from) {
                continue;
            }
            let is_mains = self.result.ours.get(to) == self.main.get(to);
            let had_room = is_free(self.ours, to) || self.ours.get(to) == self.base.get(to);
            if is_mains
                && had_room
                && let Some(id) = self.ids.from(from)
            {
                let to = Some(to.to_owned());
                self.result.ids.set(
                    id,
                    Names {
                        base: to.clone(),
                        path: to,
                    },
                );
            }
        }
        Ok(())
    }
}

/// `base` with the changes that `main` and `ours` both made, also where they are
/// right next to one that only one of them made.
fn with_shared_lines(base: &[u8], main: &[u8], ours: &[u8]) -> Result<Vec<u8>> {
    let (main_lines, our_lines) = (lines(main), lines(ours));
    let by_main = changed_lines(base, main)?;
    let mut lines = lines(base);
    for (old, new) in changed_lines(base, ours)?.into_iter().rev() {
        let is_mains = |(at, with): &(_, std::ops::Range<usize>)| {
            *at == old && main_lines[with.clone()] == our_lines[new.clone()]
        };
        if by_main.iter().any(is_mains) {
            lines.splice(old.clone(), our_lines[new.clone()].iter().copied());
        }
    }
    Ok(lines.concat())
}

/// Merges three versions of a text line by line into `(base, ours)`. Lines that
/// clash stay as they are in each; all other lines of `main` are in both.
fn merge_lines(base: &[u8], main: &[u8], ours: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
    let base = &with_shared_lines(base, main, ours)?;
    #[derive(Clone, Copy, PartialEq)]
    enum By {
        Main,
        Us,
    }
    let (by_main, by_us) = (line_hunks(base, main)?, line_hunks(base, ours)?);
    let (base, main, ours) = (lines(base), lines(main), lines(ours));
    let mut edits: Vec<_> = by_us
        .into_iter()
        .map(|(old, new)| (old, By::Us, &ours[new]))
        .chain(
            by_main
                .into_iter()
                .map(|(old, new)| (old, By::Main, &main[new])),
        )
        .collect();
    edits.sort_by_key(|(old, ..)| (old.start, old.end));

    let (mut new_base, mut new_ours) = (Vec::new(), Vec::new());
    let mut done = 0;
    // Edits that overlap or touch are settled together.
    let mut reached = 0;
    let groups = edits.chunk_by(|(before, ..), (next, ..)| {
        reached = reached.max(before.end);
        next.start <= reached
    });
    for group in groups {
        let start = group[0].0.start;
        let end = group.iter().map(|(old, ..)| old.end).max().unwrap_or(start);
        let version = |side: By| {
            let (mut text, mut at) = (Vec::new(), start);
            for (old, _, new) in group.iter().filter(|(_, by, _)| *by == side) {
                text.extend_from_slice(&base[at..old.start]);
                text.extend_from_slice(new);
                at = old.end;
            }
            text.extend_from_slice(&base[at..end]);
            text
        };
        let (was, mains, our) = (&base[start..end], version(By::Main), version(By::Us));
        for text in [&mut new_base, &mut new_ours] {
            text.extend_from_slice(&base[done..start]);
        }
        // As for whole files: what we left alone, or made what main made, is main's.
        let is_settled = our == was || our == mains;
        new_base.extend_from_slice(if is_settled { &mains } else { was });
        new_ours.extend_from_slice(if is_settled { &mains } else { &our });
        done = end;
    }
    // The rest, which nobody changed.
    for text in [&mut new_base, &mut new_ours] {
        text.extend_from_slice(&base[done..]);
    }
    Ok((new_base.concat(), new_ours.concat()))
}

fn put(files: &mut Files, path: &str, entry: Entry) -> Result<()> {
    if files.insert(path.to_owned(), entry).is_some() {
        bail!("two files at {path}");
    }
    Ok(())
}

pub fn is_inside(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Whether one is the other, or inside it.
pub fn overlaps(a: &str, b: &str) -> bool {
    a == b || is_inside(a, b) || is_inside(b, a)
}

fn has_folder(files: &Files, path: &str) -> bool {
    let inside = format!("{path}/");
    let next = files.range(inside.clone()..).next();
    next.is_some_and(|(path, _)| path.starts_with(&inside))
}

pub fn at_or_inside(files: &Files, path: &str) -> Files {
    let inside = format!("{path}/");
    let within = files
        .range(inside.clone()..)
        .take_while(|(p, _)| p.starts_with(&inside));
    let at = files.get_key_value(path).into_iter().chain(within);
    at.map(|(path, entry)| (path.clone(), *entry)).collect()
}

/// Whether nothing is at `path`, nor in the way of putting a file there.
fn is_free(files: &Files, path: &str) -> bool {
    let is_blocked = folders_of(path).any(|folder| files.contains_key(folder));
    !files.contains_key(path) && !has_folder(files, path) && !is_blocked
}
