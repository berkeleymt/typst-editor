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

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, sqlx::Type, ts_rs::TS)]
#[sqlx(type_name = "text", rename_all = "lowercase")]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Role {
    View,
    Edit,
    Admin,
}

/// The strongest role the person holds in the workspace, through their own
/// row or any of their groups.
pub async fn role(db: &PgPool, user: &User, workspace_id: Uuid) -> Result<Option<Role>> {
    let roles: Vec<Role> = sqlx::query_scalar(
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
    Ok(roles.into_iter().max())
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

/// Something a route does in a workspace, and the weakest role that may.
pub trait Action {
    const NEEDS: Role;
}

/// See the workspace, its files, sessions and history.
pub struct Read;
/// Edit files in a session and commit.
pub struct Write;
/// Change the workspace's settings.
pub struct Manage;

impl Action for Read {
    const NEEDS: Role = Role::View;
}
impl Action for Write {
    const NEEDS: Role = Role::Edit;
}
impl Action for Manage {
    const NEEDS: Role = Role::Admin;
}

/// Extractor for routes under `/{workspace}/…`: the signed-in person and the
/// workspace, after checking they may do `A` there.
pub struct Access<A: Action> {
    pub user: User,
    pub workspace: Workspace,
    pub role: Role,
    _action: PhantomData<A>,
}

impl<A: Action> FromRequestParts<AppState> for Access<A> {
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
        if role < A::NEEDS {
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
