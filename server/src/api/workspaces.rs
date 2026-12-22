//! The workspaces themselves: listing and adding them, and their settings.

use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use git2::Oid;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{ApiError, bad, repo};
use crate::{
    AppState,
    auth::{
        CurrentUser,
        perms::{Access, Manage, Read, Role, Workspace},
    },
    db::{self, EditSession, User},
    git::ops,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/workspaces", get(list).post(create))
        .route("/api/w/{workspace}", get(show).patch(change_settings))
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct WorkspaceList {
    workspaces: Vec<db::WorkspaceSummary>,
    can_create: bool,
}

async fn list(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
) -> Result<Json<WorkspaceList>, ApiError> {
    Ok(Json(WorkspaceList {
        workspaces: db::workspaces_for(&state.db, &user).await?,
        can_create: may_create(&state, &user),
    }))
}

/// Workspaces are created by members of the configured admin group.
fn may_create(state: &AppState, user: &User) -> bool {
    state
        .config
        .admin_group
        .as_ref()
        .is_some_and(|group| user.groups.0.contains(group))
}

#[derive(Deserialize)]
struct NewWorkspace {
    /// `owner/name` on GitHub.
    repo: String,
    default_branch: Option<String>,
}

async fn create(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(new): Json<NewWorkspace>,
) -> Result<StatusCode, ApiError> {
    if !may_create(&state, &user) {
        return Err(ApiError::Forbidden);
    }
    let default_branch = new.default_branch.as_deref().unwrap_or("main");
    let Some(name) = repo_name(&new.repo) else {
        return Err(bad("the repository should look like owner/name"));
    };

    // A mistake here would only show once someone opens the workspace.
    match state.repos.check(&new.repo, default_branch).await {
        Ok(ops::Remote::Ready) => {}
        Ok(ops::Remote::Empty) => {
            return Err(bad(
                "the repository is empty: push a first commit to it, then try again",
            ));
        }
        Ok(ops::Remote::NoSuchBranch) => {
            return Err(bad(&format!(
                "the repository has no branch called {default_branch}"
            )));
        }
        Err(e) => {
            let Some(reason) = e.downcast_ref::<ops::RemoteError>() else {
                return Err(e.into());
            };
            return Err(bad(&reason.to_string()));
        }
    }

    // The creator keeps admin through their own row; staff get edit through the
    // configured group. Finer rules later are more rows, not more code.
    let mut roles = vec![(db::Subject::User(&user.id), Role::Admin)];
    if let Some(group) = &state.config.admin_group {
        roles.push((db::Subject::Group(group), Role::Admin));
    }
    if let Some(group) = &state.config.staff_group {
        roles.push((db::Subject::Group(group), Role::Edit));
    }
    let created = db::create_workspace(
        &state.db,
        db::NewWorkspace {
            repo: &new.repo,
            default_branch,
            created_by: &user.id,
            roles,
        },
    )
    .await?;
    if !created {
        return Err(ApiError::Conflict(json!({
            "error": format!("there is already a workspace called {name}")
        })));
    }
    Ok(StatusCode::CREATED)
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct WorkspaceView {
    #[serde(flatten)]
    workspace: Workspace,
    role: Role,
    sessions: Vec<SessionSummary>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
struct SessionSummary {
    #[serde(flatten)]
    session: EditSession,
    /// The files it has changed, so people can tell sessions apart.
    changed: Vec<String>,
}

async fn show(
    State(state): State<AppState>,
    access: Access<Read>,
) -> Result<Json<WorkspaceView>, ApiError> {
    let open = db::open_sessions(&state.db, access.workspace.id).await?;
    let sessions = if open.is_empty() {
        Vec::new()
    } else {
        let repo = repo(&state, &access.workspace).await?;
        let mut with_renames = Vec::new();
        for session in open {
            let renames = db::session_renames(&state.db, session.id).await?;
            with_renames.push((session, renames));
        }
        repo.run(move |r| {
            with_renames
                .into_iter()
                .map(|(session, renames)| {
                    // A session whose ref can't be read is still listed.
                    let changed = (|| -> anyhow::Result<Vec<String>> {
                        let tip = ops::ref_head(r, &session.branch)?;
                        let recorded = Oid::from_str(&session.base_commit)?;
                        let base = ops::session_base(r, recorded, tip)?;
                        let changed = ops::changed_files(r, base, tip)?;
                        Ok(ops::with_renames(changed, &renames)
                            .into_iter()
                            .map(|f| f.path)
                            .collect())
                    })()
                    .unwrap_or_default();
                    Ok(SessionSummary { session, changed })
                })
                .collect()
        })
        .await?
    };
    Ok(Json(WorkspaceView {
        sessions,
        workspace: access.workspace,
        role: access.role,
    }))
}

#[derive(Deserialize)]
struct Settings {
    draft_descriptions: bool,
}

async fn change_settings(
    State(state): State<AppState>,
    access: Access<Manage>,
    Json(settings): Json<Settings>,
) -> Result<StatusCode, ApiError> {
    db::set_draft_descriptions(&state.db, access.workspace.id, settings.draft_descriptions).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The `name` of an `owner/name` on GitHub, or `None` if it isn't one.
fn repo_name(repo: &str) -> Option<&str> {
    let part = |p: &str| {
        !p.is_empty()
            && p != "."
            && p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    let (owner, name) = repo.split_once('/')?;
    (part(owner) && part(name)).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_of_repos() {
        assert_eq!(repo_name("berkeleymt/bmt-docs"), Some("bmt-docs"));
        for bad in ["berkeleymt", "berkeleymt/", "berkeleymt/../x", "a/b/c"] {
            assert_eq!(repo_name(bad), None, "{bad}");
        }
    }
}
