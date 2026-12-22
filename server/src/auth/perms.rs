//! The one permission check. Everything that touches a workspace goes through
//! the `Access` guard: a `Workspace` can only be obtained
//! from the guard, so a route that skips the check has nothing to work on.

use std::marker::PhantomData;

use anyhow::Result;
use axum::{
    extract::{FromRequestParts, RawPathParams},
    http::request::Parts,
};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{AppState, api::ApiError, auth::CurrentUser, db::User};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Role {
    View,
    Edit,
    Admin,
}

impl Role {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "view" => Some(Self::View),
            "edit" => Some(Self::Edit),
            "admin" => Some(Self::Admin),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// See the workspace, its files, sessions and history.
    Read,
    /// Edit files in a session and commit.
    Write,
    /// Change the workspace's settings.
    Manage,
}

impl Action {
    fn needs(self) -> Role {
        match self {
            Self::Read => Role::View,
            Self::Write => Role::Edit,
            Self::Manage => Role::Admin,
        }
    }
}

/// The strongest role the person holds in the workspace, through their own
/// row or any of their groups.
pub async fn role(db: &PgPool, user: &User, workspace_id: Uuid) -> Result<Option<Role>> {
    let roles: Vec<(String,)> = sqlx::query_as(
        "SELECT role FROM workspace_roles
         WHERE workspace_id = $1
           AND ((subject_type = 'user' AND subject = $2)
             OR (subject_type = 'group' AND subject = ANY($3)))",
    )
    .bind(workspace_id)
    .bind(&user.id)
    .bind(&user.groups.0)
    .fetch_all(db)
    .await?;
    Ok(roles.iter().filter_map(|(r,)| Role::parse(r)).max())
}

fn allows(role: Option<Role>, action: Action) -> bool {
    role.is_some_and(|r| r >= action.needs())
}

/// A workspace someone was allowed to act on. Only `Access` builds one.
#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Workspace {
    pub id: Uuid,
    /// The repository's name without its owner; what URLs call the workspace.
    pub name: String,
    pub repo: String,
    pub default_branch: String,
    /// Whether a language model may be sent the workspace's changes to draft
    /// commit descriptions from.
    pub draft_descriptions: bool,
    #[serde(skip)]
    _checked: (),
}

pub trait Needs {
    const ACTION: Action;
}

pub struct Read;
pub struct Write;
pub struct Manage;

impl Needs for Read {
    const ACTION: Action = Action::Read;
}
impl Needs for Write {
    const ACTION: Action = Action::Write;
}
impl Needs for Manage {
    const ACTION: Action = Action::Manage;
}

/// Extractor for routes under `/{workspace}/…`: the signed-in person and the
/// workspace, after checking they may do `A` there.
pub struct Access<A: Needs> {
    pub user: User,
    pub workspace: Workspace,
    pub role: Role,
    _action: PhantomData<A>,
}

impl<A: Needs> FromRequestParts<AppState> for Access<A> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let CurrentUser(user) = CurrentUser::from_request_parts(parts, state).await?;
        let params = RawPathParams::from_request_parts(parts, state)
            .await
            .map_err(|_| ApiError::NotFound)?;
        let name = params
            .iter()
            .find_map(|(param, value)| (param == "workspace").then_some(value))
            .ok_or(ApiError::NotFound)?;

        let row: Option<(Uuid, String, String, String, bool)> = sqlx::query_as(
            "SELECT id, name, repo, default_branch, draft_descriptions
             FROM workspaces WHERE lower(name) = lower($1)",
        )
        .bind(name)
        .fetch_optional(&state.db)
        .await
        .map_err(anyhow::Error::from)?;
        let Some((id, name, repo, default_branch, draft_descriptions)) = row else {
            return Err(ApiError::NotFound);
        };

        // Someone with no role at all learns nothing, not even that it exists.
        let Some(role) = role(&state.db, &user, id).await? else {
            return Err(ApiError::NotFound);
        };
        if !allows(Some(role), A::ACTION) {
            return Err(ApiError::Forbidden);
        }
        Ok(Self {
            user,
            workspace: Workspace {
                id,
                name,
                repo,
                default_branch,
                draft_descriptions,
                _checked: (),
            },
            role,
            _action: PhantomData,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_allow_their_own_actions_and_weaker_ones() {
        assert!(!allows(None, Action::Read));
        assert!(allows(Some(Role::View), Action::Read));
        assert!(!allows(Some(Role::View), Action::Write));
        assert!(allows(Some(Role::Edit), Action::Write));
        assert!(allows(Some(Role::Admin), Action::Write));
        assert!(!allows(Some(Role::Edit), Action::Manage));
        assert!(allows(Some(Role::Admin), Action::Manage));
    }
}
