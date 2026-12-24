//! Settling conflicts between a session and the default branch.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::post,
};
use git2::Repository;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use super::{
    ApiError,
    amend::{Amend, Amended, Settles, amend},
    author, bad, clean_path,
    files::MAX_FILE_BYTES,
    session,
};
use crate::{
    AppState,
    auth::perms::{Access, Write},
    git::ops::{self, CantRebase, Open, Unresolved},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/sessions/{session}/rebase", post(rebase))
        .route(
            "/api/w/{workspace}/sessions/{session}/resolve",
            // As JSON, a text can take twice its size: a line break is two characters.
            post(resolve).layer(DefaultBodyLimit::max(2 * MAX_FILE_BYTES)),
        )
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
            return Ok(Ok(((), open.into())));
        };
        // Main's file goes where a folder of ours is: that is what clashes.
        let is_main = open
            .held(r)?
            .iter()
            .any(|held| held.path == file && held.is_main);
        let in_the_way = ops::in_the_way(r, open.id, &file)?;
        if take_theirs && !is_main && in_the_way.iter().any(|(other, _)| *other != file) {
            return Ok(Err(()));
        }
        let mut amend = Amend::from(to);
        amend.renamed = renamed;
        Ok(Ok(((), amend)))
    };
    match amend(&state, (&session, &repo), &access.user, None, decide).await? {
        Ok(((), Amended::Done(done))) => Ok(Json(json!({ "saved": done.kept(&path) }))),
        Ok(_) => Ok(Json(json!({ "saved": null }))),
        Err(()) => Err(ApiError::Conflict(json!({
            "error": format!("Newer files are where {path} was. Nothing was changed."),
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

#[derive(Deserialize)]
struct Resolve {
    path: String,
    /// The versions the choice was made on, as the conflict was shown with.
    mine_version: String,
    theirs_version: String,
    #[serde(flatten)]
    keep: ops::Keep,
}

/// Settles a file changed both in the session and on the default branch.
async fn resolve(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<Resolve>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = &access.workspace;
    let path = clean_path(&request.path)?;
    let (session, repo, _) = session(&state, workspace, session_id).await?;
    let Resolve {
        keep,
        mine_version,
        theirs_version,
        ..
    } = request;
    let decide = move |r: &Repository, open: Open| {
        let seen = ops::Seen {
            mine: &mine_version,
            theirs: &theirs_version,
        };
        Ok(match ops::resolve(r, open, &path, keep, seen)? {
            Ok(resolved) => {
                let main_path = resolved.main_path;
                let amend = Amend {
                    to: resolved.open,
                    renamed: resolved.renamed,
                    settles: vec![Settles { path, main_path }],
                };
                Ok(((), amend))
            }
            Err(why) => Err(why),
        })
    };
    // Whether both sides are still what was seen is asked here already.
    let resolved = amend(&state, (&session, &repo), &access.user, None, decide).await?;
    match resolved {
        Ok(((), amended)) => {
            let kept = match amended {
                Amended::Done(done) => done.kept.map(|commit| commit.to_string()),
                Amended::Unchanged | Amended::Changed(_) => None,
            };
            Ok(Json(json!({ "saved": kept })))
        }
        // The session view has the new versions to merge again.
        Err(Unresolved::Stale) => Err(ApiError::Conflict(json!({
            "error": "the file changed since this was decided, or no longer conflicts; look again",
            "stale": true,
        }))),
        Err(Unresolved::Folder) => Err(bad(
            "main has a folder with this name; rename the file, or take main's version",
        )),
        Err(Unresolved::NotText) => Err(bad(
            "a deleted file, a link or one that isn't text can only be settled by keeping one side",
        )),
    }
}
