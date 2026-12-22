use std::{env, net::SocketAddr, path::PathBuf, time::Duration};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

pub struct Config {
    pub bind: SocketAddr,
    pub database_url: String,
    /// Where browsers reach the app, e.g. `https://typst.berkeley.mt`.
    pub public_url: String,
    pub oidc_issuer: String,
    pub oidc_client_id: String,
    pub oidc_client_secret: String,
    /// 32 bytes; seals refresh tokens and the login-flow cookie.
    pub secret_key: [u8; 32],
    /// Where workspace clones live.
    pub data_dir: PathBuf,
    /// Prefix a workspace's `owner/name` is appended to for its git remote.
    pub git_remote_base: String,
    /// The `groups` value whose members may create workspaces.
    pub admin_group: Option<String>,
    /// The `groups` value given edit access to each new workspace.
    pub staff_group: Option<String>,
    /// The GitHub App the server fetches and pushes as: its id and private key (PEM).
    /// Without it, remotes are used without credentials.
    pub github_app: Option<(String, String)>,
    /// How often a signed-in person's groups are rechecked with the issuer.
    pub group_recheck: Duration,
    /// How long a browser in a session may stay silent before it is taken to
    /// be gone. Browsers send a heartbeat every few seconds.
    pub live_timeout: Duration,
    /// How long compiling one document may take.
    pub typst_timeout: Duration,
    /// How often to check repositories with open sessions for outside pushes.
    pub sync_interval: Duration,
    /// How long a git remote may go silent before giving up on it.
    pub git_timeout: Duration,
    /// Verifies GitHub's webhook deliveries; without it the webhook is off.
    pub github_webhook_secret: Option<String>,
    /// Drafts commit descriptions with a language model; without it there are no drafts.
    pub openrouter_api_key: Option<String>,
    pub openrouter_url: String,
    /// The built web app. Unset in development, where Vite serves it.
    pub static_dir: Option<PathBuf>,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let key = STANDARD
            .decode(var("SECRET_KEY")?)
            .context("SECRET_KEY is not base64")?;
        ensure!(
            key.len() == 32,
            "SECRET_KEY must be 32 bytes, base64-encoded"
        );

        Ok(Self {
            // The cluster is IPv6-only; `[::]` also takes IPv4 on Linux.
            bind: env::var("BIND")
                .unwrap_or_else(|_| "[::]:3000".into())
                .parse()
                .context("BIND")?,
            database_url: var("DATABASE_URL")?,
            public_url: var("PUBLIC_URL")?.trim_end_matches('/').to_owned(),
            oidc_issuer: env::var("OIDC_ISSUER")
                .unwrap_or_else(|_| "https://id.berkeley.mt".into()),
            oidc_client_id: env::var("OIDC_CLIENT_ID").unwrap_or_else(|_| "typst".into()),
            oidc_client_secret: var("OIDC_CLIENT_SECRET")?,
            secret_key: key.try_into().expect("length checked"),
            data_dir: env::var_os("DATA_DIR").map_or_else(|| "data".into(), PathBuf::from),
            git_remote_base: env::var("GIT_REMOTE_BASE")
                .unwrap_or_else(|_| "https://github.com/".into()),
            admin_group: env::var("ADMIN_GROUP").ok().filter(|g| !g.is_empty()),
            staff_group: env::var("STAFF_GROUP").ok().filter(|g| !g.is_empty()),
            github_app: match (
                env::var("GITHUB_APP_ID"),
                env::var("GITHUB_APP_PRIVATE_KEY"),
            ) {
                (Ok(id), Ok(key)) if !id.is_empty() && !key.is_empty() => Some((id, key)),
                _ => None,
            },
            group_recheck: Duration::from_secs(
                env::var("GROUP_RECHECK_SECS")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(300),
            ),
            live_timeout: Duration::from_secs(
                env::var("LIVE_TIMEOUT_SECS")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(30),
            ),
            typst_timeout: Duration::from_secs(
                env::var("TYPST_TIMEOUT_SECS")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(30),
            ),
            sync_interval: Duration::from_secs(
                env::var("SYNC_INTERVAL_SECS")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(30),
            ),
            git_timeout: Duration::from_secs(
                env::var("GIT_TIMEOUT_SECS")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(20),
            ),
            github_webhook_secret: env::var("GITHUB_WEBHOOK_SECRET")
                .ok()
                .filter(|s| !s.is_empty()),
            openrouter_api_key: env::var("OPENROUTER_API_KEY")
                .ok()
                .filter(|s| !s.is_empty()),
            openrouter_url: env::var("OPENROUTER_URL")
                .unwrap_or_else(|_| "https://openrouter.ai/api/v1".into()),
            static_dir: env::var_os("STATIC_DIR").map(PathBuf::from),
        })
    }

    pub fn secure_cookies(&self) -> bool {
        self.public_url.starts_with("https://")
    }
}

fn var(name: &str) -> Result<String> {
    env::var(name).with_context(|| format!("{name} is not set"))
}
