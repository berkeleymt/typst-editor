//! Moving the open commit onto main: main's commit, the base the open commit is
//! compared against and the open commit's own files go in, and a new base and
//! open commit come out. A conflict is where the new base differs from main, so
//! nothing about it is recorded anywhere else.

#[cfg(test)]
mod cases;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, bail};
use git2::Repository;

use super::likeness::{Files, Likeness, Moves, is_same_kind, stays};
use super::{Entry, changed_lines, folders_of, line_hunks, lines};

/// The open commit after moving onto main.
#[derive(Debug)]
pub struct Moved {
    /// Main's files, except that what clashes is as it was before main changed it.
    pub base: Files,
    pub ours: Files,
    pub clashes: Vec<Clash>,
    /// What became of open files that don't have the same name any more.
    pub documents: Documents,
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

/// What became of a shared document whose file main moved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Document {
    MovedTo(String),
    /// Its name now holds another file, or nothing.
    Dropped,
}

/// By the names files had before; those not in it still have theirs.
pub type Documents = BTreeMap<String, Document>;

/// What became of the documents after `first` and then `next` happened.
pub fn then(mut first: Documents, mut next: Documents) -> Documents {
    for document in first.values_mut() {
        if let Document::MovedTo(to) = document
            && let Some(then) = next.remove(to)
        {
            *document = then;
        }
    }
    first.append(&mut next);
    first
}

/// What the file `path` is called now; `None` if its document was dropped.
pub fn name_after(documents: &Documents, path: &str) -> Option<String> {
    match documents.get(path) {
        None => Some(path.to_owned()),
        Some(Document::MovedTo(to)) => Some(to.clone()),
        Some(Document::Dropped) => None,
    }
}

/// The conflicts of an open commit that is on `main` already.
pub fn clashes(repo: &Repository, base: &Files, main: &Files, ours: &Files) -> Result<Vec<Clash>> {
    let likeness = Likeness::new(repo);
    Ok(Step::take(&likeness, base, main, ours, &BTreeSet::new())?.clashes)
}

/// Moves the open commit onto `main`. `open` are the files that have a shared
/// document, changed here or not. With the main commit it is already on, this
/// only drops what is no longer a change or a conflict.
pub fn move_onto(
    repo: &Repository,
    base: &Files,
    main: &Files,
    ours: &Files,
    open: &BTreeSet<String>,
) -> Result<Moved> {
    let likeness = Likeness::new(repo);
    let mut moved = Step::take(&likeness, base, main, ours, open)?;
    // What followed main can end another clash, so again until nothing changes.
    for _ in 0..8 {
        let open = open
            .iter()
            .filter_map(|path| name_after(&moved.documents, path))
            .collect();
        let mut next = Step::take(&likeness, &moved.base, main, &moved.ours, &open)?;
        let is_done = next.base == moved.base && next.ours == moved.ours;
        next.documents = then(moved.documents, next.documents);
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
        open: &BTreeSet<String>,
    ) -> Result<Moved> {
        let changed = base.keys().filter(|p| ours.get(*p) != base.get(*p));
        let changed: BTreeSet<&str> = changed.map(String::as_str).collect();
        let mut step = Step {
            likeness,
            base,
            main,
            ours,
            main_moved: likeness.moves(base, main, &changed)?,
            we_moved: likeness.moves(base, ours, &changed)?,
            mixed: Vec::new(),
            merged: Paths::default(),
            result: Moved {
                base: Files::new(),
                ours: Files::new(),
                clashes: Vec::new(),
                documents: BTreeMap::new(),
            },
        };
        step.merge_mixed()?;
        step.merge_moved()?;
        step.merge_the_rest()?;
        step.find_documents(open)?;
        step.result.clashes.sort();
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
                && !self
                    .mixed
                    .iter()
                    .any(|m| *m == at || is_inside(at, m) || is_inside(m, at))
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
        let ours_at = now(&self.we_moved, self.ours);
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
            (None, None) => return Ok(()),
            _ => true,
        };
        // Main moved it, and we put another file at its name: that isn't to follow.
        let is_clash = is_clash
            || (main_at != Some(path)
                && ours_at == Some(path)
                && !self.likeness.is_itself(self.base, self.ours, path)?);
        // The base keeps the old name in a clash, so main can't have another file there.
        if is_clash && main_at != Some(path) && !is_free(self.main, path) {
            return Ok(());
        }
        // Main left it alone and we deleted it.
        if main_at == Some(path) && ours_at.is_none() {
            return Ok(());
        }
        let main = main_at.map(|at| self.main[at]);
        let ours = ours_at.map(|at| self.ours[at]);
        let is_same_file = (self.main_moved.contains_key(path)
            || self.likeness.is_itself(self.base, self.main, path)?)
            && (self.we_moved.contains_key(path)
                || self.likeness.is_itself(self.base, self.ours, path)?);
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
        if let (Some(from), Some(to)) = (ours_at, new_ours_at)
            && from != to
        {
            let document = Document::MovedTo(to.to_owned());
            self.result.documents.insert(from.to_owned(), document);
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
                let is_same_file = self.likeness.is_itself(self.base, self.ours, path)?;
                self.merge_file(base, main, ours, is_same_file)?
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
        // What the file holds and whether it can run are changes of their own.
        if is_same_file
            && let (Some(base), Some(main), Some(ours)) = (base, main, ours)
            && is_same_kind(base, main)
            && is_same_kind(base, ours)
            && (ours.0 == main.0 || ours.0 == base.0 || main.0 == base.0)
        {
            let content = if ours.0 == base.0 { main.0 } else { ours.0 };
            let mode = if ours.1 == base.1 { main.1 } else { ours.1 };
            return Ok((Some(main), Some((content, mode))));
        }
        if is_same_file
            && let (Some(base), Some(main), Some(ours)) = (base, main, ours)
            && let Some(base_text) = self.likeness.text(base)?
            && let Some(main_text) = self.likeness.text(main)?
            && let Some(our_text) = self.likeness.text(ours)?
        {
            let mode = if ours.1 == base.1 { main.1 } else { ours.1 };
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

    /// An open file nobody changed here is main's file whatever happened to it,
    /// so only its document is looked up. Doing that while merging would hide
    /// conflicts.
    fn find_documents(&mut self, open: &BTreeSet<String>) -> Result<()> {
        let unchanged: BTreeSet<&str> = open
            .iter()
            .filter(|path| {
                let was = self.base.get(*path);
                was.is_some() && self.ours.get(*path) == was && self.main.get(*path) != was
            })
            .map(String::as_str)
            .collect();
        let moves = self.likeness.moves(self.base, self.main, &unchanged)?;
        for path in unchanged {
            // Kept with others in a folder that main has a file for.
            if self.result.ours.get(path) == self.ours.get(path) {
                continue;
            }
            let document = if let Some(to) = moves.get(path) {
                let is_mains = self.result.ours.get(*to) == self.main.get(*to);
                let had_room = is_free(self.ours, to) || self.ours.get(*to) == self.base.get(*to);
                if is_mains && had_room {
                    Document::MovedTo((*to).to_owned())
                } else {
                    Document::Dropped
                }
            } else if stays(self.base, self.main, path)
                && self.likeness.is_itself(self.base, self.main, path)?
            {
                continue;
            } else {
                Document::Dropped
            };
            self.result.documents.insert(path.to_owned(), document);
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
pub fn merge_lines(base: &[u8], main: &[u8], ours: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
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
    let mut edits = edits.as_slice();
    while let Some((first, ..)) = edits.first() {
        // Edits that overlap or touch are settled together.
        let (start, mut end) = (first.start, first.end);
        let mut count = 1;
        while let Some((next, ..)) = edits.get(count).filter(|(next, ..)| next.start <= end) {
            end = end.max(next.end);
            count += 1;
        }
        let (group, rest) = edits.split_at(count);
        edits = rest;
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
        let is_by = |side: By| group.iter().any(|(_, by, _)| *by == side);
        let (mains, our) = (version(By::Main), version(By::Us));
        for text in [&mut new_base, &mut new_ours] {
            text.extend_from_slice(&base[done..start]);
        }
        if !is_by(By::Us) || mains == our {
            new_base.extend_from_slice(&mains);
            new_ours.extend_from_slice(&mains);
        } else {
            new_base.extend_from_slice(&base[start..end]);
            new_ours.extend_from_slice(&our);
        }
        done = end;
    }
    new_base.extend_from_slice(&base[done..]);
    new_ours.extend_from_slice(&base[done..]);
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
