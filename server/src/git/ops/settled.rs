//! Conflicts that were settled. Our side, as it was before that, is kept as a
//! commit on top of the default branch's commit that it was in conflict with.
//! The commit that puts the file on the default branch has it as its second
//! parent, so a wrong choice can be seen and undone from the history.
//!
//! Until then the open commit says which sides wait for that (see `held`), and
//! what their files are called.

use anyhow::Result;
use git2::{Oid, Repository, Signature, Time, Tree};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    EDITED_BY_TRAILER, Entry, FileIds, MAIN_PATH_TRAILER, OURS_PATH_TRAILER, OURS_TRAILER, Open,
    SETTLED_TRAILER, changed_files, editor_signature, entry_at, file_at, overlaps,
    replaced::{By, quoted, replaced_trailers, saved_summary, unquoted},
    set_ref, trailer, tree_of, with_entries, with_trailers,
};

/// Each of them has a ref: `refs/editor/settled/<session>/<commit>`. Never
/// pushed, nor removed.
pub(super) const SETTLED: &str = "refs/editor/settled/";

/// Our side of a conflict that is being settled.
pub struct OurSide {
    /// The default branch's commit that it was in conflict with.
    pub main: Oid,
    /// The file, or the folder of ours that is where main has a file.
    pub path: String,
    /// What main calls it; `None` if it deleted it.
    pub main_path: Option<String>,
    /// What is there; nothing, if we deleted it.
    pub files: Vec<(String, Entry)>,
    /// The names of those who edited it.
    pub edited_by: Vec<String>,
}

/// Keeps our side of a conflict that is settled `by` someone, who `replaced`
/// these files of it.
pub fn keep_settled(
    repo: &Repository,
    session: Uuid,
    side: OurSide,
    replaced: &[String],
    by: By,
    at: Option<Time>,
) -> Result<Oid> {
    let main = repo.find_commit(side.main)?;
    let gone = side.main_path.iter().chain([&side.path]);
    let gone = gone.map(|path| (path.clone(), None));
    let put = side
        .files
        .into_iter()
        .map(|(path, entry)| (path, Some(entry)));
    let tree = with_entries(repo, main.tree()?, &gone.chain(put).collect::<Vec<_>>())?;

    let summary = saved_summary(replaced)
        .unwrap_or_else(|| format!("Before settling the conflict in {}", quoted(&side.path)));
    let mut trailers = replaced_trailers(replaced, &by);
    trailers.push(format!("{SETTLED_TRAILER}{}", quoted(&side.path)));
    if let Some(path) = &side.main_path {
        trailers.push(format!("{MAIN_PATH_TRAILER}{}", quoted(path)));
    }
    trailers.push(format!("{EDITED_BY_TRAILER}{}", side.edited_by.join("; ")));

    let at = at.unwrap_or(editor_signature()?.when());
    let sig = Signature::new(&by.author.name, &by.author.email, &at)?;
    let message = with_trailers(&summary, &trailers);
    let commit = repo.commit(None, &sig, &sig, &message, &tree, &[&main])?;
    let name = format!("{SETTLED}{session}/{commit}");
    set_ref(repo, &name, commit, "settled conflict")?;
    Ok(commit)
}

/// Our side of a settled conflict, as it is kept.
#[derive(Debug)]
pub(super) struct Kept {
    pub commit: Oid,
    /// The default branch's commit that it was in conflict with.
    pub main: Oid,
    pub path: String,
    /// What main called it there; `None` if it had deleted it.
    pub main_path: Option<String>,
    edited_by: String,
}

impl Kept {
    pub fn read(repo: &Repository, commit: Oid) -> Result<Self> {
        let commit = repo.find_commit(commit)?;
        let message = commit.message()?;
        let find = |key: &str| trailer(message, key);
        Ok(Self {
            commit: commit.id(),
            main: commit.parent_id(0)?,
            path: find(SETTLED_TRAILER).map(unquoted).unwrap_or_default(),
            main_path: find(MAIN_PATH_TRAILER).map(unquoted),
            edited_by: find(EDITED_BY_TRAILER).unwrap_or_default().to_owned(),
        })
    }

    /// What it has other than main had.
    fn files(&self, repo: &Repository) -> Result<Vec<(String, Option<Entry>)>> {
        let tree = tree_of(repo, self.commit)?;
        let changed = changed_files(repo, self.main, self.commit)?.into_iter();
        Ok(changed
            .map(|file| (file.path.clone(), file_at(&tree, &file.path)))
            .collect())
    }
}

/// Our side of a settled conflict that waits for a commit to take it along.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Waiting {
    /// What `keep_settled` made.
    #[serde(with = "oid")]
    pub commit: Oid,
    /// The files it is about.
    pub ids: Vec<Uuid>,
    /// What the file, or the folder of ours, is called now.
    pub path: String,
    /// What main calls it now; `None` if it had deleted it.
    pub main_path: Option<String>,
}

mod oid {
    use git2::Oid;
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(oid: &Oid, to: S) -> Result<S::Ok, S::Error> {
        to.collect_str(oid)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<Oid, D::Error> {
        Oid::from_str(&String::deserialize(from)?).map_err(D::Error::custom)
    }
}

impl Waiting {
    /// The same once the files `before` are `after`.
    pub(super) fn renamed(self, before: &FileIds, after: &FileIds) -> Self {
        let names = |id: Option<Uuid>| after.names(id?);
        // Another file can have the name of one that was deleted.
        let is_it = |id: &Uuid| {
            let had = before.names(*id);
            had.is_some_and(|had| had.all().any(|name| name == self.path))
        };
        let own = self.ids.iter().copied().find(is_it);
        // A folder of ours has the name of main's file.
        let ours = names(own.or_else(|| before.from(&self.path))).and_then(|now| {
            let name = now.path.as_ref().or(now.base.as_ref());
            name.cloned()
        });
        let mains = self.main_path.map(|path| {
            let now = names(before.from(&path)).and_then(|now| now.base.clone());
            now.unwrap_or(path)
        });
        Self {
            path: ours.unwrap_or(self.path),
            main_path: mains,
            ..self
        }
    }
}

/// Whether the history of `main` has `commit`.
pub(super) fn is_in(repo: &Repository, main: Oid, commit: Oid) -> Result<bool> {
    Ok(main == commit || repo.graph_descendant_of(main, commit)?)
}

/// A settled side that a commit takes along.
#[derive(Debug)]
pub struct Settled {
    kept: Kept,
    /// What the file is called now; main's name for it if ours is gone.
    pub path: String,
    /// What main calls it, if it has it under another name.
    main_path: Option<String>,
}

/// The settled sides that can go with a commit of `tree` on the open commit's
/// main: those with none of their files among the changes that are `left`.
/// Before that, they would show others what nobody has committed.
pub(super) fn settled_with(
    repo: &Repository,
    open: Open,
    left: &[String],
    tree: &Tree,
) -> Result<Vec<Settled>> {
    let waiting = open.waiting(repo)?;
    if waiting.is_empty() {
        return Ok(Vec::new());
    }
    let main_tree = tree_of(repo, open.main)?;
    let files = open.file_ids(repo)?;
    let mut settled = Vec::new();
    for side in waiting {
        let kept = Kept::read(repo, side.commit)?;
        // Not one on a commit that a force push took off the branch: that would put it back.
        if !is_in(repo, open.main, kept.main)? {
            continue;
        }
        let of_files = side.ids.iter().filter_map(|id| files.names(*id));
        let mut names = of_files
            .flat_map(|names| names.all())
            .chain([&*side.path])
            .chain(side.main_path.as_deref());
        if names.any(|name| left.iter().any(|path| overlaps(name, path))) {
            continue;
        }
        let main_path = side
            .main_path
            .clone()
            .filter(|path| entry_at(&main_tree, path).is_some());
        let path = match &main_path {
            Some(main_path) if entry_at(tree, &side.path).is_none() => main_path.clone(),
            _ => side.path.clone(),
        };
        let main_path = main_path.filter(|main_path| *main_path != path);
        settled.push(Settled {
            kept,
            path,
            main_path,
        });
    }
    Ok(settled)
}

/// The commit that is the second parent of the one that takes these sides, as
/// no commit has more than two.
pub(super) fn joined(repo: &Repository, settled: &[Settled], summary: &str) -> Result<Option<Oid>> {
    let mut sides = settled.iter().map(|settled| &settled.kept);
    let Some(first) = sides.next() else {
        return Ok(None);
    };
    let sig = editor_signature()?;
    let mut joined = first.commit;
    for side in sides {
        // Of a file settled twice, the side from before anyone settled it stays.
        let tree = with_entries(repo, tree_of(repo, joined)?, &side.files(repo)?)?;
        let parents = [&repo.find_commit(joined)?, &repo.find_commit(side.commit)?];
        let message = format!("Before settling conflicts: {summary}");
        joined = repo.commit(None, &sig, &sig, &message, &tree, &parents)?;
    }
    Ok(Some(joined))
}

impl Settled {
    /// How the commit that takes it says so.
    pub(super) fn trailers(&self) -> Vec<String> {
        let mut trailers = vec![format!("{SETTLED_TRAILER}{}", quoted(&self.path))];
        if let Some(path) = &self.main_path {
            trailers.push(format!("{MAIN_PATH_TRAILER}{}", quoted(path)));
        }
        if self.kept.path != self.path {
            trailers.push(format!("{OURS_PATH_TRAILER}{}", quoted(&self.kept.path)));
        }
        trailers.push(format!("{OURS_TRAILER}{}", self.kept.commit));
        trailers.push(format!("{EDITED_BY_TRAILER}{}", self.kept.edited_by));
        trailers
    }
}
