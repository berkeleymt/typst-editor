//! OpenID Connect client for id.berkeley.mt (Dex; Discord is its only login).

use std::sync::RwLock;

use anyhow::{Context, Result};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use openidconnect::{
    AuthorizationCode, ClientId, ClientSecret, CsrfToken, EndpointMaybeSet, EndpointNotSet,
    EndpointSet, IssuerUrl, Nonce, OAuth2TokenResponse, PkceCodeChallenge, PkceCodeVerifier,
    RedirectUrl, RefreshToken, RequestTokenError, Scope, TokenResponse,
    core::{
        CoreAuthenticationFlow, CoreClient, CoreErrorResponseType, CoreIdToken,
        CoreProviderMetadata, CoreTokenResponse,
    },
    reqwest,
};
use serde::Deserialize;

use crate::{config::Config, db::UserClaims};

type Client = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

pub struct Oidc {
    /// Holds the issuer's signing keys as of the last discovery. `None` until
    /// someone needs the issuer: the server runs without it.
    client: RwLock<Option<Client>>,
    http: reqwest::Client,
    registration: Registration,
}

/// How the issuer knows this app.
struct Registration {
    issuer: IssuerUrl,
    client_id: ClientId,
    client_secret: ClientSecret,
    redirect_url: RedirectUrl,
}

impl Registration {
    /// A client with the signing keys the issuer has now.
    async fn discover(&self, http: &reqwest::Client) -> Result<Client> {
        let metadata = CoreProviderMetadata::discover_async(self.issuer.clone(), http)
            .await
            .with_context(|| format!("OIDC discovery at {}", *self.issuer))?;
        Ok(CoreClient::from_provider_metadata(
            metadata,
            self.client_id.clone(),
            Some(self.client_secret.clone()),
        )
        .set_redirect_uri(self.redirect_url.clone()))
    }
}

pub struct AuthRequest {
    pub url: String,
    pub state: String,
    pub nonce: String,
    pub pkce_verifier: String,
}

pub struct Tokens {
    pub claims: UserClaims,
    pub refresh_token: Option<String>,
}

pub enum RefreshError {
    /// id.berkeley.mt says the login is over (revoked, replaced, or Discord ended it).
    Refused,
    /// We could not find out (outage, misconfiguration); the login may still be good.
    Unknown(anyhow::Error),
}

impl Oidc {
    pub fn new(config: &Config) -> Result<Self> {
        let http = reqwest::ClientBuilder::new()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()?;
        let registration = Registration {
            issuer: IssuerUrl::new(config.oidc_issuer.clone())?,
            client_id: ClientId::new(config.oidc_client_id.clone()),
            client_secret: ClientSecret::new(config.oidc_client_secret.clone()),
            redirect_url: RedirectUrl::new(format!("{}/auth/callback", config.public_url))?,
        };
        Ok(Self {
            client: RwLock::default(),
            http,
            registration,
        })
    }

    async fn client(&self) -> Result<Client> {
        let known = self.client.read().expect("not poisoned").clone();
        match known {
            Some(client) => Ok(client),
            None => self.rediscover().await,
        }
    }

    /// Reads the issuer's signing keys again. Dex replaces them every few
    /// hours, so a token signed with a key we haven't seen is expected.
    async fn rediscover(&self) -> Result<Client> {
        let client = self.registration.discover(&self.http).await?;
        *self.client.write().expect("not poisoned") = Some(client.clone());
        Ok(client)
    }

    /// Checks an ID token the issuer just handed us, fetching its keys again
    /// if the token doesn't verify against the ones we hold.
    async fn verify(&self, id_token: &CoreIdToken, nonce: Option<&Nonce>) -> Result<()> {
        let check = |client: &Client| match nonce {
            Some(nonce) => id_token
                .claims(&client.id_token_verifier(), nonce)
                .map(|_| ()),
            None => id_token
                .claims(&client.id_token_verifier(), |_: Option<&Nonce>| Ok(()))
                .map(|_| ()),
        };
        if check(&self.client().await?).is_ok() {
            return Ok(());
        }
        Ok(check(&self.rediscover().await?)?)
    }

    pub async fn authorize(&self) -> Result<AuthRequest> {
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (url, state, nonce) = self
            .client()
            .await?
            .authorize_url(
                CoreAuthenticationFlow::AuthorizationCode,
                CsrfToken::new_random,
                Nonce::new_random,
            )
            // `groups`: permissions mapped from Discord roles. `offline_access`: a
            // refresh token, so those are re-read without a new login.
            .add_scope(Scope::new("profile".into()))
            .add_scope(Scope::new("email".into()))
            .add_scope(Scope::new("groups".into()))
            .add_scope(Scope::new("offline_access".into()))
            .set_pkce_challenge(challenge)
            .url();
        Ok(AuthRequest {
            url: url.into(),
            state: state.into_secret(),
            nonce: nonce.secret().clone(),
            pkce_verifier: verifier.into_secret(),
        })
    }

    pub async fn redeem(
        &self,
        code: String,
        pkce_verifier: String,
        nonce: String,
    ) -> Result<Tokens> {
        let response = self
            .client()
            .await?
            .exchange_code(AuthorizationCode::new(code))?
            .set_pkce_verifier(PkceCodeVerifier::new(pkce_verifier))
            .request_async(&self.http)
            .await
            .context("redeeming the sign-in code")?;
        self.tokens(&response, Some(&Nonce::new(nonce))).await
    }

    /// Reads the person's claims again. The refresh token returned replaces the one given.
    pub async fn refresh(&self, refresh_token: String) -> Result<Tokens, RefreshError> {
        let unknown = RefreshError::Unknown;
        let response = self
            .client()
            .await
            .map_err(unknown)?
            .exchange_refresh_token(&RefreshToken::new(refresh_token))
            .map_err(|e| unknown(e.into()))?
            .request_async(&self.http)
            .await
            .map_err(|e| match &e {
                RequestTokenError::ServerResponse(r)
                    if *r.error() == CoreErrorResponseType::InvalidGrant =>
                {
                    RefreshError::Refused
                }
                _ => unknown(e.into()),
            })?;
        // A refreshed token carries no nonce of ours to compare.
        self.tokens(&response, None).await.map_err(unknown)
    }

    /// Reads the issuer's answer, once its ID token is checked.
    async fn tokens(&self, response: &CoreTokenResponse, nonce: Option<&Nonce>) -> Result<Tokens> {
        let id_token = response.id_token().context("no ID token")?;
        self.verify(id_token, nonce).await?;
        Ok(Tokens {
            claims: user_claims(id_token)?,
            refresh_token: response.refresh_token().map(|t| t.secret().clone()),
        })
    }
}

/// Starts the one `groups` entry that isn't a permission: the address of the
/// person's Discord avatar, which Dex has no claim for.
const AVATAR_PREFIX: &str = "discord:avatar:";

/// Reads the claims we use from an ID token that has already been verified.
fn user_claims(id_token: &CoreIdToken) -> Result<UserClaims> {
    #[derive(Deserialize)]
    struct Payload {
        sub: String,
        name: Option<String>,
        preferred_username: Option<String>,
        email: Option<String>,
        #[serde(default)]
        groups: Vec<String>,
    }

    let jwt = id_token.to_string();
    let payload = jwt.split('.').nth(1).context("malformed ID token")?;
    let p: Payload = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload)?)?;
    let (avatars, groups): (Vec<_>, Vec<_>) = p
        .groups
        .into_iter()
        .partition(|group| group.starts_with(AVATAR_PREFIX));
    Ok(UserClaims {
        name: p
            .name
            .or(p.preferred_username)
            .or_else(|| p.email.clone())
            .unwrap_or_else(|| p.sub.clone()),
        id: p.sub,
        email: p.email,
        avatar_url: avatars
            .first()
            .map(|entry| entry[AVATAR_PREFIX.len()..].to_owned()),
        groups,
    })
}
