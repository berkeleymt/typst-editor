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
    author, clean_path, session,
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
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let author = author(&access.user);
    let take_theirs = matches!(request.keep, Settle::Theirs);
    let file = path.clone();
    let decide = move |r: &Repository, open: Open| {
        // Someone else may have settled it, which is as good.
        let Some((to, renamed)) = ops::settle(r, open, &file, take_theirs, &author)? else {
            let folder = match take_theirs {
                true => ops::take_folder(r, open, &file)?,
                false => None,
            };
            return Ok(Ok((
                (),
                folder.map_or(open.into(), |taken| Amend {
                    to: taken.open,
                    renamed: taken.renamed,
                    settles: vec![Settles {
                        path: file.clone(),
                        main_path: taken.main_path,
                    }],
                }),
            )));
        };
        // Under our name for it, main's file goes where a folder of ours is: that is what clashes.
        let held = open.held(r)?.into_iter().find(|held| held.path == file);
        let to_name = held.and_then(|held| match held.theirs_path {
            Some(name) => Some(name),
            None => (!held.is_main).then_some(held.path),
        });
        if let Some(name) = to_name.filter(|_| take_theirs) {
            let in_the_way = ops::in_the_way(r, open.id, &name)?;
            if in_the_way.iter().any(|(other, _)| *other != file) {
                return Ok(Err(name));
            }
        }
        let mut amend = Amend::from(to);
        amend.renamed = renamed;
        Ok(Ok(((), amend)))
    };
    match amend(&state, (&session, &repo), &access.user, None, decide).await? {
        Ok(((), Amended::Done(done))) => Ok(Json(json!({ "saved": done.kept(&path) }))),
        Ok(_) => Ok(Json(json!({ "saved": null }))),
        Err(name) => Err(ApiError::Conflict(json!({
            "error": format!("There are other files at {name}. Nothing was changed."),
        }))),
    }
}

/// Puts main's side of every conflict into the files. The text stays as it is
/// if any of them can't have it.
async fn rebase(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let main = access.workspace.default_branch.clone();
    let decide = move |r: &Repository, open: Open| {
        Ok(ops::rebase(r, open, &main)?.map(|rebased| {
            let settles = rebased.put_in.into_iter();
            let amend = Amend {
                to: rebased.open,
                renamed: rebased.renamed,
                settles: settles
                    .map(|(path, main_path)| Settles { path, main_path })
                    .collect(),
            };
            ((), amend)
        }))
    };
    let refused = match amend(&state, (&session, &repo), &access.user, None, decide).await? {
        Ok(((), amended)) => {
            let kept = match amended {
                Amended::Done(done) => done.kept.map(|commit| commit.to_string()),
                Amended::Unchanged | Amended::Changed(_) => None,
            };
            return Ok(Json(json!({ "saved": kept })));
        }
        Err(refused) => refused,
    };
    let (error, paths) = match refused {
        CantRebase::Broken(paths) => (
            "Fix the conflict markers first, or press “Mark as resolved”.",
            paths,
        ),
        CantRebase::Other(paths) => ("Settle the conflict from the revert first.", paths),
    };
    Err(ApiError::Conflict(json!({
        "error": format!("{error} Nothing was changed: {}.", paths.join(", ")),
        "paths": paths,
    })))
}
