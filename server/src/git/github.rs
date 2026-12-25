//! Authenticating to GitHub as the editor's GitHub App, so it can fetch and
//! push repositories the App is installed on.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use openidconnect::reqwest;
use serde::{Deserialize, Serialize};

use super::ops::RemoteError;

/// GitHub answers the same for a repository that doesn't exist and for one the
/// App isn't installed on.
const NOT_INSTALLED: &str =
    "the repository wasn't found, or the editor's GitHub App isn't installed on it";
const API: &str = "https://api.github.com";
const UNREACHABLE: &str = "GitHub couldn't be reached";
/// Installation tokens last an hour; get a new one well before that.
const TOKEN_LIFETIME: Duration = Duration::from_secs(50 * 60);

pub struct GithubApp {
    app_id: String,
    key: EncodingKey,
    http: reqwest::Client,
    api: String,
    /// Per `owner/name`: a token and when to stop using it.
    tokens: Mutex<HashMap<String, (String, SystemTime)>>,
}

#[derive(Serialize)]
struct Claims<'a> {
    iat: u64,
    exp: u64,
    iss: &'a str,
}

#[derive(Deserialize)]
struct Installation {
    id: u64,
}

#[derive(Deserialize)]
struct AccessToken {
    token: String,
}

impl GithubApp {
    /// Gives up on a request that takes longer than `timeout`.
    pub fn new(app_id: String, private_key_pem: &str, timeout: Duration) -> Result<Self> {
        Ok(Self {
            app_id,
            key: EncodingKey::from_rsa_pem(private_key_pem.as_bytes())
                .context("GITHUB_APP_PRIVATE_KEY is not an RSA private key in PEM form")?,
            http: reqwest::Client::builder().timeout(timeout).build()?,
            api: API.to_owned(),
            tokens: Mutex::default(),
        })
    }

    /// A token that can fetch and push `repo` (`owner/name`) over HTTPS, as
    /// the password for the user `x-access-token`.
    pub async fn token(&self, repo: &str) -> Result<String> {
        let now = SystemTime::now();
        if let Some((token, until)) = self.tokens.lock().unwrap().get(repo)
            && *until > now
        {
            return Ok(token.clone());
        }

        let jwt = self.jwt(now)?;
        let installation: Installation = self
            .get_json(
                self.http
                    .get(format!("{}/repos/{repo}/installation", self.api)),
                &jwt,
            )
            .await
            .map_err(|e| {
                let status = e.downcast_ref::<reqwest::Error>().and_then(|e| e.status());
                if status == Some(reqwest::StatusCode::NOT_FOUND) {
                    e.context(RemoteError::Unreachable(NOT_INSTALLED))
                } else {
                    e
                }
            })
            .with_context(|| format!("is the GitHub App installed on {repo}?"))?;
        let (api, id) = (&self.api, installation.id);
        let url = format!("{api}/app/installations/{id}/access_tokens");
        let access: AccessToken = self.get_json(self.http.post(url), &jwt).await?;

        self.tokens.lock().unwrap().insert(
            repo.to_owned(),
            (access.token.clone(), now + TOKEN_LIFETIME),
        );
        Ok(access.token)
    }

    /// Identifies the App itself to GitHub's API.
    fn jwt(&self, now: SystemTime) -> Result<String> {
        let now = now.duration_since(UNIX_EPOCH)?.as_secs();
        // Backdated a minute for clock drift; GitHub allows at most ten minutes.
        let claims = Claims {
            iat: now - 60,
            exp: now + 9 * 60,
            iss: &self.app_id,
        };
        Ok(jsonwebtoken::encode(
            &Header::new(Algorithm::RS256),
            &claims,
            &self.key,
        )?)
    }

    async fn get_json<T: serde::de::DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
        jwt: &str,
    ) -> Result<T> {
        let request = request
            .bearer_auth(jwt)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "bmt-typst-editor");
        let answer = async { request.send().await?.error_for_status()?.bytes().await };
        let answer = answer.await.map_err(|e| {
            let is_silent = e.status().is_none();
            let e = anyhow::Error::new(e);
            if is_silent {
                e.context(RemoteError::Unreachable(UNREACHABLE))
            } else {
                e
            }
        })?;
        Ok(serde_json::from_slice(&answer)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_silent_github_is_given_up_on() {
        // Takes connections, and never answers.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let app = GithubApp {
            app_id: "1".into(),
            key: EncodingKey::from_secret(b"unused").unwrap(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_millis(200))
                .build()
                .unwrap(),
            api: format!("http://{}", listener.local_addr().unwrap()),
            tokens: Mutex::default(),
        };
        let request = app.http.get(&app.api);
        let asked = app.get_json::<Installation>(request, "jwt");
        let asked = tokio::time::timeout(Duration::from_secs(10), asked).await;
        let failed = asked.expect("gives up").err().expect("no answer");
        assert!(matches!(
            failed.downcast_ref(),
            Some(RemoteError::Unreachable(UNREACHABLE))
        ));
    }
}
