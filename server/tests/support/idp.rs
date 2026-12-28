//! A stand-in for id.berkeley.mt: an OIDC issuer the tests control. It signs
//! ID tokens like Dex does, with a `groups` claim, and like Dex keeps one
//! refresh token per person, replaced on every sign-in and refresh.

use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    sync::{Arc, Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Form, Json, Router,
    extract::{Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use rsa::{RsaPrivateKey, pkcs1::EncodeRsaPrivateKey, traits::PublicKeyParts};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;

pub const CLIENT_ID: &str = "typst";
pub const CLIENT_SECRET: &str = "test-client-secret";

#[derive(Clone)]
pub struct Idp {
    pub url: String,
    state: Arc<Mutex<People>>,
    /// How many refreshes have been asked for.
    refreshes: Arc<AtomicUsize>,
    /// Taken while answers to refreshes are held back.
    answering: Arc<tokio::sync::Mutex<()>>,
    /// What the answer to the next sign-in waits for.
    sign_in_held: Arc<Mutex<Option<oneshot::Receiver<()>>>>,
    down: Arc<AtomicBool>,
}

#[derive(Default)]
struct People {
    /// By `sub`: their groups, or `None` once the issuer no longer vouches for them.
    groups: HashMap<String, Option<Vec<String>>>,
    /// Sign-in codes not yet redeemed: the person and the request's nonce.
    codes: HashMap<String, (String, String)>,
    /// The one refresh token each person currently holds.
    refresh_tokens: HashMap<String, String>,
    issued: u64,
    /// Which signing key is in use; the earlier one is no longer published.
    key: usize,
}

/// The issuer's signing keys: the one it starts with and the one it rotates
/// to. Made once for all tests, since making one takes a while.
fn key(generation: usize) -> &'static RsaPrivateKey {
    static KEYS: [OnceLock<RsaPrivateKey>; 2] = [OnceLock::new(), OnceLock::new()];
    KEYS[generation].get_or_init(|| RsaPrivateKey::new(&mut rsa::rand_core::OsRng, 2048).unwrap())
}

impl Idp {
    pub async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let idp = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            state: Arc::default(),
            refreshes: Arc::default(),
            answering: Arc::default(),
            sign_in_held: Arc::default(),
            down: Arc::default(),
        };
        let router = Router::new()
            .route("/.well-known/openid-configuration", get(discovery))
            .route("/keys", get(keys))
            .route("/auth", get(authorize))
            .route("/token", post(token))
            .layer(middleware::from_fn_with_state(idp.clone(), outage))
            .with_state(idp.clone());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        idp
    }

    /// Adds a person, or changes the groups of one who exists.
    pub fn person(&self, sub: &str, groups: &[&str]) {
        let groups = groups.iter().map(|g| (*g).to_owned()).collect();
        self.state
            .lock()
            .unwrap()
            .groups
            .insert(sub.to_owned(), Some(groups));
    }

    /// The person left the Discord server: refreshes for them are refused.
    pub fn remove(&self, sub: &str) {
        self.state
            .lock()
            .unwrap()
            .groups
            .insert(sub.to_owned(), None);
    }

    /// Holds back the answers to refreshes until dropped. The tokens are
    /// replaced all the same.
    pub async fn hold_refreshes(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.answering.clone().lock_owned().await
    }

    /// Holds back the answer to the next sign-in, and no other, until dropped.
    /// The person's token is replaced all the same.
    pub fn hold_next_sign_in(&self) -> oneshot::Sender<()> {
        let (hold, held) = oneshot::channel();
        *self.sign_in_held.lock().unwrap() = Some(held);
        hold
    }

    /// Whether the sign-in to hold back has come.
    pub fn is_holding_sign_in(&self) -> bool {
        self.sign_in_held.lock().unwrap().is_none()
    }

    /// Answers everything with an error, as the proxy before the issuer does
    /// while that is down, or works again.
    pub fn set_down(&self, down: bool) {
        self.down.store(down, Ordering::SeqCst);
    }

    pub fn refreshes(&self) -> usize {
        self.refreshes.load(Ordering::SeqCst)
    }

    /// Starts signing with a new key and stops publishing the old one, as Dex
    /// does every few hours (it keeps old keys a while; this is the hard case).
    pub fn rotate_keys(&self) {
        self.state.lock().unwrap().key = 1;
    }

    fn id_token(
        &self,
        generation: usize,
        sub: &str,
        groups: &[String],
        nonce: Option<&str>,
    ) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut claims = json!({
            "iss": self.url,
            "sub": sub,
            "aud": CLIENT_ID,
            "iat": now,
            "exp": now + 3600,
            "name": name_of(sub),
            "email": format!("{sub}@example.org"),
            "groups": groups,
        });
        if let Some(nonce) = nonce {
            claims["nonce"] = json!(nonce);
        }
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(format!("key-{generation}"));
        let pem = key(generation).to_pkcs1_pem(Default::default()).unwrap();
        let key = EncodingKey::from_rsa_pem(pem.as_bytes()).unwrap();
        jsonwebtoken::encode(&header, &claims, &key).unwrap()
    }

    fn tokens(&self, people: &mut People, sub: &str, nonce: Option<&str>) -> Response {
        let Some(Some(groups)) = people.groups.get(sub).cloned() else {
            return refused();
        };
        people.issued += 1;
        let refresh_token = format!("refresh-{sub}-{}", people.issued);
        people
            .refresh_tokens
            .insert(sub.to_owned(), refresh_token.clone());
        Json(json!({
            "access_token": format!("access-{}", people.issued),
            "token_type": "bearer",
            "expires_in": 3600,
            "refresh_token": refresh_token,
            "id_token": self.id_token(people.key, sub, &groups, nonce),
        }))
        .into_response()
    }
}

/// "ada" signs in as "Ada".
pub fn name_of(sub: &str) -> String {
    let mut name = sub.to_owned();
    name[..1].make_ascii_uppercase();
    name
}

fn refused() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": "invalid_grant" })),
    )
        .into_response()
}

async fn outage(State(idp): State<Idp>, request: Request, next: Next) -> Response {
    if idp.down.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    next.run(request).await
}

async fn discovery(State(idp): State<Idp>) -> Json<Value> {
    Json(json!({
        "issuer": idp.url,
        "authorization_endpoint": format!("{}/auth", idp.url),
        "token_endpoint": format!("{}/token", idp.url),
        "jwks_uri": format!("{}/keys", idp.url),
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "scopes_supported": ["openid", "profile", "email", "groups", "offline_access"],
    }))
}

async fn keys(State(idp): State<Idp>) -> Json<Value> {
    let generation = idp.state.lock().unwrap().key;
    let public = key(generation).to_public_key();
    Json(json!({ "keys": [{
        "kty": "RSA",
        "use": "sig",
        "alg": "RS256",
        "kid": format!("key-{generation}"),
        "n": URL_SAFE_NO_PAD.encode(public.n().to_bytes_be()),
        "e": URL_SAFE_NO_PAD.encode(public.e().to_bytes_be()),
    }] }))
}

#[derive(Deserialize)]
struct Authorize {
    redirect_uri: String,
    state: String,
    nonce: String,
    /// Who is signing in; a real issuer would ask.
    r#as: String,
}

async fn authorize(State(idp): State<Idp>, Query(q): Query<Authorize>) -> Redirect {
    let mut people = idp.state.lock().unwrap();
    people.issued += 1;
    let code = format!("code-{}", people.issued);
    people.codes.insert(code.clone(), (q.r#as, q.nonce));
    Redirect::to(&format!("{}?code={code}&state={}", q.redirect_uri, q.state))
}

#[derive(Deserialize)]
struct Token {
    grant_type: String,
    code: Option<String>,
    refresh_token: Option<String>,
}

async fn token(State(idp): State<Idp>, Form(form): Form<Token>) -> Response {
    let refresh = form.grant_type == "refresh_token";
    let answer = idp.redeem(form);
    if refresh {
        idp.refreshes.fetch_add(1, Ordering::SeqCst);
        drop(idp.answering.lock().await);
    } else {
        let held = idp.sign_in_held.lock().unwrap().take();
        if let Some(held) = held {
            let _ = held.await;
        }
    }
    answer
}

impl Idp {
    fn redeem(&self, form: Token) -> Response {
        let mut people = self.state.lock().unwrap();
        match form.grant_type.as_str() {
            "authorization_code" => {
                let Some((sub, nonce)) = form.code.and_then(|c| people.codes.remove(&c)) else {
                    return refused();
                };
                self.tokens(&mut people, &sub, Some(&nonce))
            }
            "refresh_token" => {
                let token = form.refresh_token.unwrap_or_default();
                let holder = people
                    .refresh_tokens
                    .iter()
                    .find(|(_, held)| **held == token)
                    .map(|(sub, _)| sub.clone());
                match holder {
                    Some(sub) => self.tokens(&mut people, &sub, None),
                    // Replaced by a later sign-in or refresh, like Dex.
                    None => refused(),
                }
            }
            _ => refused(),
        }
    }
}
