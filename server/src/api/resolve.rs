//! Settling conflicts between a session and the default branch.

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use git2::Repository;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{
    ApiError,
    amend::{Amend, Amended, Settles, amend},
    author, clean_path, has_others, session,
};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    git::ops::{self, CantRebase, Open},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/sessions/{session}/rebase", post(rebase))
        .route("/api/w/{workspace}/sessions/{session}/settle", post(settle))
}

/// Which version of a file ends the conflict that it shows.
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Settle {
    /// The file as it is now, even with markers in it.
    Current,
    /// The one that the session's clashes with.
    Theirs,
}

#[derive(Deserialize)]
struct SettleFile {
    path: String,
    keep: Settle,
}

/// Ends the conflict that a file shows. Taking the markers out of its text does
/// that as well.
async fn settle(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<SettleFile>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let path = clean_path(&request.path)?;
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    let author = author(&access.user);
    let take_theirs = matches!(request.keep, Settle::Theirs);
    let file = path.clone();
    let decide = move |r: &Repository, open: Open| {
        let Some((to, renamed)) = ops::settle(r, open, &file, take_theirs, &author)? else {
            if take_theirs && let Some(taken) = ops::take_folder(r, open, &file)? {
                let amend = Amend {
                    to: taken.open,
                    renamed: taken.renamed,
                    settles: vec![Settles {
                        path: file,
                        main_path: taken.main_path,
                    }],
                };
                return Ok(((), amend));
            }
            // Someone else may have settled it, which is as good.
            return Ok(((), open.into()));
        };
        if take_theirs {
            // Under our name for it, main's file goes where a folder of ours is: that is what clashes.
            let held = open.held(r)?.into_iter().find(|held| held.path == file);
            let to_name = held.and_then(|held| {
                let ours = (!held.is_main).then_some(held.path);
                held.theirs_path.or(ours)
            });
            if let Some(name) = to_name
                && has_others(r, open, &name, &file)?
            {
                return Err(ApiError::Conflict(json!({
                    "error": format!("There are other files at {name}. Nothing was changed."),
                })));
            }
        }
        let mut amend = Amend::from(to);
        amend.renamed = renamed;
        Ok(((), amend))
    };
    let ((), amended) = amend(&state, (session_id, &repo), &access.user, None, decide).await?;
    let saved = match amended {
        Amended::Done(done) => done.kept(&path),
        Amended::Unchanged | Amended::Changed(_) => None,
    };
    Ok(Json(json!({ "saved": saved })))
}

/// Puts main's side of every conflict into the files. The text stays as it is
/// if any of them can't have it.
async fn rebase(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    let main = access.workspace.default_branch.clone();
    let decide = move |r: &Repository, open: Open| {
        let rebased = ops::rebase(r, open, &main)??;
        let settles = rebased.put_in.into_iter();
        let amend = Amend {
            to: rebased.open,
            renamed: rebased.renamed,
            settles: settles
                .map(|(path, main_path)| Settles { path, main_path })
                .collect(),
        };
        Ok(((), amend))
    };
    let ((), amended) = amend(&state, (session_id, &repo), &access.user, None, decide).await?;
    let saved = match amended {
        Amended::Done(done) => done.kept.map(|commit| commit.to_string()),
        Amended::Unchanged | Amended::Changed(_) => None,
    };
    Ok(Json(json!({ "saved": saved })))
}

impl From<CantRebase> for ApiError {
    fn from(refused: CantRebase) -> Self {
        let (error, paths) = match refused {
            CantRebase::Broken(paths) => (
                "Fix the conflict markers first, or press “Mark as resolved”.",
                paths,
            ),
            CantRebase::Other(paths) => ("Settle the conflict from the revert first.", paths),
        };
        Self::Conflict(json!({
            "error": format!("{error} Nothing was changed: {}.", paths.join(", ")),
            "paths": paths,
        }))
    }
}
