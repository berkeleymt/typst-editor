//! Conflicts that were settled before the open commit said which of our sides
//! wait for a commit. They are the ones that the default branch's history
//! doesn't have, and what their files are called now is found out here, once.

use std::cmp::Reverse;

use anyhow::Result;
use git2::{Oid, Repository};
use uuid::Uuid;

use super::{
    Open, Uncommitted, entry_at, name_since, overlaps,
    settled::{Kept, SETTLED, Waiting, is_in},
    tree_of,
};

/// Named a file of the session's side by its id.
const FILE_TRAILER: &str = "Session-file: ";

impl Open {
    /// The same with the sides that the session settled before.
    pub fn with_settled_before(self, repo: &Repository, session: Uuid) -> Result<Self> {
        let known = self.waiting(repo)?;
        let mut found = Vec::new();
        for reference in repo.references_glob(&format!("{SETTLED}{session}/*"))? {
            let Some(commit) = reference?.target() else {
                continue;
            };
            let main = Kept::read(repo, commit)?.main;
            // A start where this failed can have been followed by others.
            if known.iter().any(|side| side.commit == commit) {
                continue;
            }
            if is_in(repo, self.main, commit)? || !is_in(repo, self.main, main)? {
                continue;
            }
            let (since, _) = repo.graph_ahead_behind(self.main, main)?;
            let time = Reverse(repo.find_commit(commit)?.time());
            found.push((since, time, commit));
        }
        found.sort();
        let waiting = found
            .into_iter()
            .map(|(.., commit)| self.found(repo, commit));
        self.with_waiting(repo, waiting.collect::<Result<_>>()?)
    }

    fn found(self, repo: &Repository, commit: Oid) -> Result<Waiting> {
        let kept = Kept::read(repo, commit)?;
        let now_on_main = |path: &String| -> Result<String> {
            let now = name_since(repo, self.main, kept.main, path)?;
            Ok(now.unwrap_or_else(|| path.clone()))
        };
        let main_path = kept.main_path.as_ref().map(now_on_main).transpose()?;
        let is_mains = kept.main_path.as_ref() == Some(&kept.path);
        let ours = main_path.clone().filter(|_| is_mains);
        let ours = ours.unwrap_or_else(|| kept.path.clone());

        let message = repo.find_commit(commit)?.message()?.to_owned();
        let ids = message
            .lines()
            .filter_map(|line| line.strip_prefix(FILE_TRAILER));
        let mut ids: Vec<Uuid> = ids.map(Uuid::parse_str).collect::<Result<_, _>>()?;
        let files = Uncommitted::read(repo, self)?;
        if ids.is_empty() {
            let mut names = files.ids.iter().flat_map(|(_, names)| names.all());
            ids = match files.ids.find(&ours) {
                Some(id) => vec![id],
                None if names.any(|path| overlaps(path, &ours)) => Vec::new(),
                // It may be any of those that are changed.
                None => files.changed().into_iter().collect(),
            };
            return Ok(Waiting {
                commit,
                ids,
                path: ours,
                main_path,
            });
        }
        // A folder has no id, so it is called what it was.
        let is_folder = entry_at(&tree_of(repo, commit)?, &kept.path)
            .is_some_and(|(_, mode)| mode == i32::from(git2::FileMode::Tree));
        let file = ids.first().filter(|_| !is_folder);
        let now = file.and_then(|id| files.ids.path(*id));
        Ok(Waiting {
            commit,
            path: now.map_or(ours, str::to_owned),
            main_path,
            ids,
        })
    }
}
