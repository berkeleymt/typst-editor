//! Conflicts that were settled. Our side, as it was before that, is kept as a
//! commit on top of the default branch's commit that it was in conflict with.
//! The commit that puts the file on the default branch has it as its second
//! parent, so a wrong choice can be seen and undone from the history.
//!
//! Until then the open commit says which sides wait for that (see `held`), and
//! the ids of their files.

use anyhow::Result;
use git2::{Oid, Repository, Signature, Time, Tree};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    EDITED_BY_TRAILER, Entry, MAIN_PATH_TRAILER, OURS_PATH_TRAILER, OURS_TRAILER, Open,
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
    /// The files it is about. No commit takes it while one of them is left.
    pub ids: Vec<Uuid>,
    /// The file that has its name, and the one that has main's; `None` if there
    /// was none, as for a folder. It is called what they are.
    pub file: Option<Uuid>,
    pub main_file: Option<Uuid>,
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
        // One that is gone is called what it was.
        let now = side.file.and_then(|id| files.names(id));
        let now = now.and_then(|names| names.path.as_ref().or(names.base.as_ref()));
        let path = now.unwrap_or(&kept.path);
        let mains = side.main_file.and_then(|id| files.names(id)?.base.as_ref());
        let main_path = kept.main_path.as_ref().map(|path| mains.unwrap_or(path));
        let of_files = side.ids.iter().filter_map(|id| files.names(*id));
        let names = of_files
            .flat_map(|names| names.all())
            .chain([&**path])
            .chain(main_path.map(|path| &**path));
        let is_left = |name: &str| left.iter().any(|path| overlaps(name, path));
        if names.into_iter().any(is_left) {
            continue;
        }
        let main_path = main_path.filter(|path| entry_at(&main_tree, path).is_some());
        let path = match main_path {
            Some(main_path) if entry_at(tree, path).is_none() => main_path,
            _ => path,
        };
        let main_path = main_path.filter(|main_path| *main_path != path).cloned();
        let path = path.clone();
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
