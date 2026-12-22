//! GitHub's webhook: a push to a workspace's repository updates its open sessions.

use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use sha2::Sha256;

use super::ApiError;
use crate::{AppState, db, sync};

/// The most GitHub sends in one delivery.
const MAX_DELIVERY_BYTES: usize = 25 << 20;

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/github/webhook",
        post(webhook).layer(DefaultBodyLimit::max(MAX_DELIVERY_BYTES)),
    )
}

#[derive(Deserialize)]
struct Push {
    repository: Repository,
}

#[derive(Deserialize)]
struct Repository {
    full_name: String,
}

async fn webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let Some(secret) = &state.config.github_webhook_secret else {
        return Err(ApiError::NotFound);
    };
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if !signed(secret, &body, header("x-hub-signature-256")) {
        return Err(ApiError::Unauthorized);
    }
    if header("x-github-event") != Some("push") {
        return Ok(StatusCode::NO_CONTENT);
    }
    let Ok(push) = serde_json::from_slice::<Push>(&body) else {
        return Err(ApiError::BadRequest("not a push event".into()));
    };
    if let Some(workspace) = db::workspace_by_repo(&state.db, &push.repository.full_name).await? {
        // GitHub wants an answer within seconds; the fetch can take longer.
        sync::workspace_soon(&state, workspace);
    }
    Ok(StatusCode::ACCEPTED)
}

/// Whether `signature` (`sha256=<hex>`) is the HMAC of `body` under `secret`.
fn signed(secret: &str, body: &[u8], signature: Option<&str>) -> bool {
    let Some(signature) = signature
        .and_then(|s| s.strip_prefix("sha256="))
        .and_then(|s| hex::decode(s).ok())
    else {
        return false;
    };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length works");
    mac.update(body);
    // Compares in constant time.
    mac.verify_slice(&signature).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_signature() {
        // The example from GitHub's documentation on validating deliveries.
        let secret = "It's a Secret to Everybody";
        let body = b"Hello, World!";
        let good = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
        assert!(signed(secret, body, Some(good)));
        assert!(!signed(secret, b"Hello, World?", Some(good)));
        assert!(!signed("another secret", body, Some(good)));
        assert!(!signed(secret, body, Some("sha256=nothex")));
        assert!(!signed(secret, body, None));
    }
}
