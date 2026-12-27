//! Conflicts that were settled. Our side, as it was before that, is kept as a
//! commit on top of the default branch's commit that it was in conflict with.
//! The commit that puts the file on the default branch has it as its second
//! parent, so a wrong choice can be seen and undone from the history.
//!
//! Which sides still have to go there isn't recorded: they are the ones that
//! the default branch's history doesn't have.

use std::cmp::Reverse;
use std::collections::BTreeSet;

use anyhow::Result;
use git2::{Oid, Repository, Signature, Time, Tree};
use uuid::Uuid;

use super::{
    EDITED_BY_TRAILER, Entry, MAIN_PATH_TRAILER, OURS_PATH_TRAILER, OURS_TRAILER, Open,
    SETTLED_TRAILER, at_or_inside, changed_files, editor_signature, entry_at, file_at,
    file_ids::Names,
    likeness::files_in,
    name_since, overlaps,
    replaced::{By, quoted, replaced_trailers, saved_summary, unquoted},
    set_ref, trailer, tree_of, with_entries, with_trailers,
};

/// Each of them has a ref: `refs/editor/settled/<session>/<commit>`. Never
/// pushed, nor removed.
pub(super) const SETTLED: &str = "refs/editor/settled/";

/// Names a file of the session's side by its id (see `FileIds`).
const FILE_TRAILER: &str = "Session-file: ";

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
    /// Which files those are, or which one we deleted.
    pub ids: Vec<Uuid>,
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
    trailers.extend(side.ids.iter().map(|id| format!("{FILE_TRAILER}{id}")));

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
    /// The files it is about; none if it is from before files had ids.
    ids: Vec<Uuid>,
    edited_by: String,
}

impl Kept {
    pub fn read(repo: &Repository, commit: Oid) -> Result<Self> {
        let commit = repo.find_commit(commit)?;
        let message = commit.message()?;
        let find = |key: &str| trailer(message, key);
        let ids = message
            .lines()
            .filter_map(|line| line.strip_prefix(FILE_TRAILER));
        Ok(Self {
            ids: ids.map(Uuid::parse_str).collect::<Result<_, _>>()?,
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

/// The session's sides that aren't in the history of `main` yet, that of the
/// latest conflict first.
fn waiting(repo: &Repository, session: Uuid, main: Oid) -> Result<Vec<Kept>> {
    let mut commits = BTreeSet::new();
    for reference in repo.references_glob(&format!("{SETTLED}{session}/*"))? {
        commits.extend(reference?.target());
    }
    if commits.is_empty() {
        return Ok(Vec::new());
    }
    let mut history = repo.revwalk()?;
    history.push(main)?;
    for commit in history {
        if commits.remove(&commit?) && commits.is_empty() {
            break;
        }
    }
    let mut waiting = Vec::new();
    for commit in commits {
        let kept = Kept::read(repo, commit)?;
        // Not one on a commit that a force push took off the branch: that would put it back.
        if kept.main == main || repo.graph_descendant_of(main, kept.main)? {
            let (since, _) = repo.graph_ahead_behind(main, kept.main)?;
            waiting.push((since, Reverse(repo.find_commit(commit)?.time()), kept));
        }
    }
    waiting.sort_by_key(|(since, time, _)| (*since, *time));
    Ok(waiting.into_iter().map(|(.., kept)| kept).collect())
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

fn names_of(names: &Names) -> Vec<String> {
    names.all().map(str::to_owned).collect()
}

/// The settled sides that can go with a commit of `tree` on the open commit's
/// main: those with none of their files among the changes that are `left`.
/// Before that, they would show others what nobody has committed.
pub(super) fn settled_with(
    repo: &Repository,
    session: Uuid,
    open: Open,
    left: &[String],
    tree: &Tree,
) -> Result<Vec<Settled>> {
    let waiting = waiting(repo, session, open.main)?;
    if waiting.is_empty() {
        return Ok(Vec::new());
    }
    let main_tree = tree_of(repo, open.main)?;
    let files = open.file_ids(repo)?;
    let mut settled = Vec::new();
    for kept in waiting {
        // On main it is followed commit by commit: moved and rewritten over
        // several of them, it isn't like it was any more.
        let now_on_main = |path: &String| -> Result<String> {
            let now = name_since(repo, open.main, kept.main, path)?;
            Ok(now.unwrap_or_else(|| path.clone()))
        };
        let main_path = kept.main_path.as_ref().map(now_on_main).transpose()?;
        let is_mains = kept.main_path.as_ref() == Some(&kept.path);
        let ours = main_path.clone().filter(|_| is_mains);
        let ours = ours.unwrap_or_else(|| kept.path.clone());
        let side = files_in(repo, &tree_of(repo, kept.commit)?)?;
        let side = at_or_inside(&side, &kept.path);
        let ids = match &*kept.ids {
            [] => files.find(&ours).into_iter().collect(),
            ids => ids.to_vec(),
        };
        // It may be any of those that are left. A folder has no id, but is still there.
        let is_known = files
            .iter()
            .any(|(_, names)| names.all().any(|path| overlaps(path, &ours)));
        if !is_known && kept.ids.is_empty() && !left.is_empty() {
            continue;
        }
        let mut names: BTreeSet<String> = main_path.iter().chain([&ours]).cloned().collect();
        names.extend(
            side.keys()
                .map(|path| format!("{ours}{}", &path[kept.path.len()..])),
        );
        names.extend(
            ids.iter()
                .filter_map(|id| files.names(*id))
                .flat_map(names_of),
        );
        // A folder has no id, so it is called what it was.
        let one = ids
            .first()
            .filter(|_| side.is_empty() || side.contains_key(&kept.path));
        let now = one.and_then(|id| files.path(*id));
        let mut path = now.map_or(ours, str::to_owned);
        if left
            .iter()
            .any(|path| names.iter().any(|name| overlaps(name, path)))
        {
            continue;
        }
        let main_path = main_path.filter(|path| entry_at(&main_tree, path).is_some());
        if entry_at(tree, &path).is_none()
            && let Some(main_path) = &main_path
        {
            path = main_path.clone();
        }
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
