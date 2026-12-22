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

/// How long a sign-in may take to save its refresh token after the issuer
/// has stopped taking the earlier one.
const SIGN_IN_SAVED: std::time::Duration = std::time::Duration::from_secs(1);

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
        // replaces the token.
        Err(RefreshError::Refused) => {
            tokio::time::sleep(SIGN_IN_SAVED).await;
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
    let request = state.oidc.authorize();
    let flow = LoginFlow {
        state: request.state,
        nonce: request.nonce,
        pkce_verifier: request.pkce_verifier,
        return_to: q
            .return_to
            .filter(|p| is_local_path(p))
            .unwrap_or_else(|| "/".into()),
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
) -> Result<Response, LoginError> {
    let flow = jar
        .get(LOGIN_COOKIE)
        .and_then(|c| URL_SAFE_NO_PAD.decode(c.value()).ok())
        .and_then(|sealed| seal::open(&state.config.secret_key, &sealed).ok())
        .and_then(|json| serde_json::from_slice::<LoginFlow>(&json).ok())
        .ok_or_else(|| LoginError("this sign-in expired; try again".into()))?;
    let jar = jar.remove(removal(LOGIN_COOKIE));

    if let Some(error) = q.error {
        return Err(LoginError(q.error_description.unwrap_or(error)));
    }
    let (Some(code), Some(returned_state)) = (q.code, q.state) else {
        return Err(LoginError("the sign-in response was incomplete".into()));
    };
    if returned_state != flow.state {
        return Err(LoginError("this sign-in did not match; try again".into()));
    }

    let tokens = state
        .oidc
        .redeem(code, flow.pkce_verifier, flow.nonce)
        .await
        .map_err(LoginError::internal)?;
    db::upsert_user(&state.db, &tokens.claims)
        .await
        .map_err(LoginError::internal)?;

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
    .await
    .map_err(LoginError::internal)?;

    let session = cookie(&state, SESSION_COOKIE, token, Duration::days(SESSION_DAYS));
    Ok((jar.add(session), Redirect::to(&flow.return_to)).into_response())
}

async fn logout(State(state): State<AppState>, jar: CookieJar) -> Result<Response, ApiError> {
    if let Some(c) = jar.get(SESSION_COOKIE) {
        db::delete_session(&state.db, &session_id(c.value())).await?;
    }
    Ok((jar.remove(removal(SESSION_COOKIE)), StatusCode::NO_CONTENT).into_response())
}

/// A failed sign-in, shown to the person by the web app's sign-in page.
struct LoginError(String);

impl LoginError {
    fn internal(e: anyhow::Error) -> Self {
        tracing::error!("sign-in failed: {e:#}");
        Self("sign-in failed; try again".into())
    }
}

impl IntoResponse for LoginError {
    fn into_response(self) -> Response {
        let message: String = url_encode(&self.0);
        Redirect::to(&format!("/login?error={message}")).into_response()
    }
}

fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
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

    #[test]
    fn url_encode_escapes_reserved_characters() {
        assert_eq!(url_encode("try again & again"), "try%20again%20%26%20again");
    }
}
