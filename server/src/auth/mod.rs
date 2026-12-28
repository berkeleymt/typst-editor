//! Login through id.berkeley.mt and the browser sessions that follow it.

mod oidc;
pub mod perms;
mod seal;

use axum::{
    Router,
    extract::{FromRequestParts, Query, State},
    http::{HeaderMap, StatusCode, request::Parts},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime};

pub use oidc::Oidc;
use oidc::RefreshError;

use crate::{AppState, api::ApiError, db};

const SESSION_COOKIE: &str = "typst_session";
const LOGIN_COOKIE: &str = "typst_login";
const SESSION_DAYS: i64 = 30;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/auth/login", get(login))
        .route("/auth/callback", get(callback))
        .route("/auth/logout", post(logout))
}

/// The signed-in person. Handlers that take this reject signed-out requests with 401.
pub struct CurrentUser(pub db::User);

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        signed_in(state, &parts.headers)
            .await?
            .map(CurrentUser)
            .ok_or(ApiError::Unauthorized)
    }
}

/// Who the request's session cookie signs in, if anyone, with their groups
/// rechecked when due. Long-lived connections call it again to find out
/// whether that is still so.
pub async fn signed_in(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<db::User>, ApiError> {
    let jar = CookieJar::from_headers(headers);
    let Some(cookie) = jar.get(SESSION_COOKIE) else {
        return Ok(None);
    };
    let session_id = session_id(cookie.value());

    refresh_if_due(state, &session_id).await;

    Ok(db::session_user(&state.db, &session_id).await?)
}

async fn refresh_if_due(state: &AppState, session_id: &str) {
    let every = state.config.group_recheck.as_secs_f64();
    let (user_id, sealed) = match db::claim_refresh(&state.db, session_id, every).await {
        Ok(Some(claimed)) => claimed,
        Ok(None) => return,
        Err(e) => return tracing::warn!("claiming session refresh: {e:#}"),
    };
    // In a task of its own: a request can be dropped at any point, and the new
    // token has to be saved once the issuer has taken the old one.
    let state = state.clone();
    let refresh = tokio::spawn(async move {
        if let Err(e) = refresh(&state, &user_id, &sealed).await {
            // Keep the session: an outage at id.berkeley.mt should not sign everyone out.
            tracing::warn!("refreshing session: {e:#}");
        }
    });
    let _ = refresh.await;
}

async fn refresh(state: &AppState, user_id: &str, sealed: &[u8]) -> anyhow::Result<()> {
    let token = String::from_utf8(seal::open(&state.config.secret_key, sealed)?)?;
    match state.oidc.refresh(token).await {
        Ok(tokens) => {
            db::upsert_user(&state.db, &tokens.claims).await?;
            if let Some(new) = tokens.refresh_token {
                let new = seal::seal(&state.config.secret_key, new.as_bytes());
                db::replace_refresh_token(&state.db, user_id, sealed, &new).await?;
            }
        }
        // Either the issuer no longer vouches for them (left the server, or
        // revoked), or they signed in on another device meanwhile, which
        // replaces the token. Once the lock is ours, that sign-in has saved
        // the new one.
        Err(RefreshError::Refused) => {
            let _signing_in = state.signing_in.lock().await;
            db::delete_sessions_with_token(&state.db, user_id, sealed).await?
        }
        Err(RefreshError::Unknown(e)) => return Err(e),
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct LoginFlow {
    state: String,
    nonce: String,
    pkce_verifier: String,
    return_to: String,
}

#[derive(Deserialize)]
struct LoginQuery {
    return_to: Option<String>,
}

async fn login(
    State(state): State<AppState>,
    Query(q): Query<LoginQuery>,
    jar: CookieJar,
) -> Response {
    let return_to = q
        .return_to
        .filter(|p| is_local_path(p))
        .unwrap_or_else(|| "/".into());
    let request = match state.oidc.authorize().await {
        Ok(request) => request,
        Err(e) => return LoginError::from(e).shown(&return_to),
    };
    let flow = LoginFlow {
        state: request.state,
        nonce: request.nonce,
        pkce_verifier: request.pkce_verifier,
        return_to,
    };
    let sealed = seal::seal(
        &state.config.secret_key,
        &serde_json::to_vec(&flow).expect("serializable"),
    );
    let cookie = cookie(
        &state,
        LOGIN_COOKIE,
        URL_SAFE_NO_PAD.encode(sealed),
        Duration::minutes(10),
    );
    (jar.add(cookie), Redirect::to(&request.url)).into_response()
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

async fn callback(
    State(state): State<AppState>,
    Query(q): Query<CallbackQuery>,
    jar: CookieJar,
) -> Response {
    let flow = jar
        .get(LOGIN_COOKIE)
        .and_then(|c| URL_SAFE_NO_PAD.decode(c.value()).ok())
        .and_then(|sealed| seal::open(&state.config.secret_key, &sealed).ok())
        .and_then(|json| serde_json::from_slice::<LoginFlow>(&json).ok());
    let Some(flow) = flow else {
        return LoginError("this sign-in expired; try again".into()).shown("/");
    };
    let return_to = flow.return_to.clone();
    // In a task of its own, like a refresh: the tab can close at any point.
    let signed_in = {
        let state = state.clone();
        tokio::spawn(async move { sign_in(&state, q, flow).await })
    };
    match signed_in.await.expect("signing in doesn't panic") {
        Ok(session) => {
            let jar = jar.remove(removal(LOGIN_COOKIE)).add(session);
            (jar, Redirect::to(&return_to)).into_response()
        }
        Err(e) => e.shown(&return_to),
    }
}

/// Finishes the sign-in `flow` with the issuer's answer: the new session's cookie.
async fn sign_in(
    state: &AppState,
    q: CallbackQuery,
    flow: LoginFlow,
) -> Result<Cookie<'static>, LoginError> {
    if let Some(error) = q.error {
        return Err(LoginError(q.error_description.unwrap_or(error)));
    }
    let (Some(code), Some(returned_state)) = (q.code, q.state) else {
        return Err(LoginError("the sign-in response was incomplete".into()));
    };
    if returned_state != flow.state {
        return Err(LoginError("this sign-in did not match; try again".into()));
    }

    // One at a time: the issuer takes only the last refresh token it gave a
    // person, so that has to be the last one saved.
    let _signing_in = state.signing_in.lock().await;
    let tokens = state
        .oidc
        .redeem(code, flow.pkce_verifier, flow.nonce)
        .await?;
    db::upsert_user(&state.db, &tokens.claims).await?;

    let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let sealed = tokens
        .refresh_token
        .map(|t| seal::seal(&state.config.secret_key, t.as_bytes()));
    db::create_session(
        &state.db,
        &session_id(&token),
        &tokens.claims.id,
        sealed.as_deref(),
        OffsetDateTime::now_utc() + Duration::days(SESSION_DAYS),
    )
    .await?;

    Ok(cookie(
        state,
        SESSION_COOKIE,
        token,
        Duration::days(SESSION_DAYS),
    ))
}

async fn logout(State(state): State<AppState>, jar: CookieJar) -> Result<Response, ApiError> {
    if let Some(c) = jar.get(SESSION_COOKIE) {
        db::delete_session(&state.db, &session_id(c.value())).await?;
    }
    Ok((jar.remove(removal(SESSION_COOKIE)), StatusCode::NO_CONTENT).into_response())
}

/// A failed sign-in, shown to the person by the web app's sign-in page.
struct LoginError(String);

impl From<anyhow::Error> for LoginError {
    fn from(e: anyhow::Error) -> Self {
        tracing::error!("sign-in failed: {e:#}");
        Self("sign-in failed; try again".into())
    }
}

impl LoginError {
    /// Trying again from there still ends at `return_to`.
    fn shown(self, return_to: &str) -> Response {
        let message = utf8_percent_encode(&self.0, NON_ALPHANUMERIC);
        let return_to = utf8_percent_encode(return_to, NON_ALPHANUMERIC);
        Redirect::to(&format!("/login?error={message}&return_to={return_to}")).into_response()
    }
}

fn session_id(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

fn cookie(
    state: &AppState,
    name: &'static str,
    value: String,
    max_age: Duration,
) -> Cookie<'static> {
    Cookie::build((name, value))
        .path("/")
        .http_only(true)
        // Lax, not Strict: the callback arrives as a redirect from id.berkeley.mt.
        .same_site(SameSite::Lax)
        .secure(state.config.secure_cookies())
        .max_age(max_age)
        .build()
}

fn removal(name: &'static str) -> Cookie<'static> {
    Cookie::build((name, "")).path("/").build()
}

/// Only paths on this site, so `return_to` can't send people elsewhere.
/// Browsers drop tabs and line breaks from addresses: `/\t/` is `//` to them.
fn is_local_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains(|c: char| c == '\\' || c.is_control())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn return_to_stays_on_this_site() {
        assert!(is_local_path("/w/problems/file.typ"));
        assert!(!is_local_path("//evil.example"));
        assert!(!is_local_path("/\\evil.example"));
        assert!(!is_local_path("/\t/evil.example"));
        assert!(!is_local_path("/\n/evil.example"));
        assert!(!is_local_path("https://evil.example"));
    }
}
