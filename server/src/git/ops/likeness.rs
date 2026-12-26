//! Which file is which in two versions of a workspace.

use std::cell::RefCell;
use std::cmp::{Ordering, Reverse};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::rc::Rc;

use anyhow::Result;
use git2::{FileMode, ObjectType, Oid, Repository};

use super::{Entry, line_hunks, lines};

/// Every file, link and submodule of a tree, by path.
pub type Files = BTreeMap<String, Entry>;

/// The new names of files that moved, by their old names.
pub type Moves<'a> = BTreeMap<&'a str, &'a str>;

/// The files of `tree`. Names that aren't UTF-8, which the editor can't show,
/// are left out.
pub fn files_in(repo: &Repository, tree: &git2::Tree) -> Result<Files> {
    fn add(repo: &Repository, tree: &git2::Tree, folder: &str, files: &mut Files) -> Result<()> {
        for entry in tree {
            let Ok(name) = entry.name() else { continue };
            let path = format!("{folder}{name}");
            if entry.kind() == Some(ObjectType::Tree) {
                add(
                    repo,
                    &repo.find_tree(entry.id())?,
                    &format!("{path}/"),
                    files,
                )?;
            } else {
                files.insert(path, (entry.id(), entry.filemode()));
            }
        }
        Ok(())
    }
    let mut files = Files::new();
    add(repo, tree, "", &mut files)?;
    Ok(files)
}

/// Whether both are files, both links or both submodules. One of these is never
/// the same file as another.
pub fn is_same_kind(a: Entry, b: Entry) -> bool {
    let kind = |entry: Entry| entry.1 & 0o170000;
    kind(a) == kind(b)
}

/// Whether the path has the same kind of thing in both, so that it can be the same file.
pub fn stays(from: &Files, to: &Files, path: &str) -> bool {
    matches!((from.get(path), to.get(path)), (Some(a), Some(b)) if is_same_kind(*a, *b))
}

struct Text {
    content: Vec<u8>,
    /// A hash of each line, sorted.
    lines: Vec<u64>,
}

/// How much files are alike. Remembers what it has read and compared.
pub struct Likeness<'r> {
    pub repo: &'r Repository,
    texts: RefCell<HashMap<Oid, Option<Rc<Text>>>>,
    compared: RefCell<HashMap<(Oid, Oid), f64>>,
}

impl<'r> Likeness<'r> {
    pub fn new(repo: &'r Repository) -> Self {
        Self {
            repo,
            texts: RefCell::default(),
            compared: RefCell::default(),
        }
    }

    fn read(&self, entry: Entry) -> Result<Option<Rc<Text>>> {
        if !is_same_kind(entry, (entry.0, FileMode::Blob.into())) {
            return Ok(None);
        }
        if let Some(text) = self.texts.borrow().get(&entry.0) {
            return Ok(text.clone());
        }
        let blob = self.repo.find_blob(entry.0)?;
        let text = (!blob.is_binary()).then(|| {
            let content = blob.content().to_vec();
            let mut lines: Vec<u64> = lines(&content)
                .iter()
                .map(|line| {
                    let mut hasher = DefaultHasher::new();
                    line.hash(&mut hasher);
                    hasher.finish()
                })
                .collect();
            lines.sort_unstable();
            Rc::new(Text { content, lines })
        });
        self.texts.borrow_mut().insert(entry.0, text.clone());
        Ok(text)
    }

    /// The content of a text file; `None` for images, links and submodules.
    pub fn text(&self, entry: Entry) -> Result<Option<Vec<u8>>> {
        Ok(self.read(entry)?.map(|text| text.content.clone()))
    }

    pub fn is_text(&self, entry: Entry) -> Result<bool> {
        Ok(self.read(entry)?.is_some())
    }

    /// How much of two files is the same, from 0 to 1.
    pub fn of(&self, a: Entry, b: Entry) -> Result<f64> {
        Ok(self.at_least(a, b, 0.)?.unwrap_or(0.))
    }

    /// The same, or `None` if that is less than `least`.
    fn at_least(&self, a: Entry, b: Entry, least: f64) -> Result<Option<f64>> {
        let alike = if !is_same_kind(a, b) {
            0.
        } else if a.0 == b.0 {
            1.
        } else if let (Some(x), Some(y)) = (self.read(a)?, self.read(b)?) {
            let known = self.compared.borrow().get(&(a.0, b.0)).copied();
            let share = |same: usize| 2. * same as f64 / (x.lines.len() + y.lines.len()) as f64;
            match known {
                Some(alike) => alike,
                // Comparing line by line is slow, and most pairs have nothing in common.
                None if share(in_both(&x.lines, &y.lines)) < least => return Ok(None),
                None => {
                    let hunks = line_hunks(&x.content, &y.content)?;
                    let gone: usize = hunks.iter().map(|(old, _)| old.len()).sum();
                    let alike = share(x.lines.len() - gone);
                    self.compared.borrow_mut().insert((a.0, b.0), alike);
                    alike
                }
            }
        } else {
            0.
        };
        Ok((alike >= least).then_some(alike))
    }

    /// The files that moved between two versions: each one and its new name are
    /// each other's closest match among all that changed, and at least half the
    /// same. Of equally close ones, the one whose path ends the same way wins.
    /// Only `wanted` files are looked up.
    pub fn moves<'a>(
        &self,
        from: &'a Files,
        to: &'a Files,
        wanted: &BTreeSet<&str>,
    ) -> Result<Moves<'a>> {
        let changed: Vec<&String> = from.keys().filter(|p| from.get(*p) != to.get(*p)).collect();
        let new: Vec<&String> = to.keys().filter(|p| !stays(from, to, p)).collect();
        let mut moves = Moves::new();
        for path in changed.iter().filter(|p| wanted.contains(p.as_str())) {
            let own = match to.get(*path) {
                Some(entry) => self.of(from[*path], *entry)?,
                None => 0.,
            };
            let mut best: Option<(Closeness, &String)> = None;
            for name in &new {
                let least = best.as_ref().map_or(0.5, |(closeness, _)| closeness.alike);
                let Some(alike) = self.at_least(from[*path], to[*name], least)? else {
                    continue;
                };
                let closeness = Closeness::new(alike, path, name);
                if alike > own && best.as_ref().is_none_or(|(best, _)| closeness > *best) {
                    best = Some((closeness, name));
                }
            }
            let Some((closeness, name)) = best else {
                continue;
            };
            let mut taken = false;
            // Nothing is closer than `path` itself, so it needn't be left out.
            for other in &changed {
                let alike = self.at_least(from[*other], to[name], closeness.alike)?;
                taken |= alike.is_some_and(|alike| Closeness::new(alike, other, name) > closeness);
            }
            if !taken {
                moves.insert(path, name);
            }
        }
        Ok(moves)
    }

    /// Whether `side` still has the base's file at `path`, and not another one
    /// that was put there: what is there now isn't closer to another file that
    /// changed, nor is the base's file closer to what is at another file's name.
    pub fn is_itself(&self, base: &Files, side: &Files, path: &str) -> Result<bool> {
        let (Some(&was), Some(&is)) = (base.get(path), side.get(path)) else {
            return Ok(true);
        };
        if was == is {
            return Ok(true);
        }
        let own = self.of(was, is)?;
        let closer = |a, b| Ok::<_, anyhow::Error>(self.at_least(a, b, own)?.filter(|x| *x > own));
        for (other, &its) in base {
            let now = side.get(other);
            if other == path || now == Some(&its) {
                continue;
            }
            if closer(its, is)?.is_some() {
                return Ok(false);
            }
            if let Some(&now) = now
                && let Some(alike) = closer(was, now)?
                && alike > self.of(its, now)?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// How well a new file matches an old one.
#[derive(PartialEq, PartialOrd)]
struct Closeness<'a> {
    alike: f64,
    /// How many names at the end of the two paths are the same.
    same_ending: usize,
    /// How many characters at the start of the two paths are the same, for
    /// copies of one file that all were renamed.
    same_start: usize,
    /// Of old files that are as close, the first by name is closer, so that no
    /// two are as close to one new file.
    from: Reverse<&'a str>,
}

impl<'a> Closeness<'a> {
    fn new(alike: f64, a: &'a str, b: &str) -> Self {
        let pairs = a.rsplit('/').zip(b.rsplit('/'));
        Self {
            alike,
            same_ending: pairs.take_while(|(a, b)| a == b).count(),
            same_start: a.chars().zip(b.chars()).take_while(|(a, b)| a == b).count(),
            from: Reverse(a),
        }
    }
}

/// How many entries two sorted lists have in common.
fn in_both(a: &[u64], b: &[u64]) -> usize {
    let (mut i, mut j, mut found) = (0, 0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            Ordering::Less => i += 1,
            Ordering::Greater => j += 1,
            Ordering::Equal => {
                found += 1;
                i += 1;
                j += 1;
            }
        }
    }
    found
}
