use std::{env, net::SocketAddr, path::PathBuf, time::Duration};

use anyhow::{Context, Result};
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
    /// How long after its last edit a changed file is committed by itself.
    pub idle_commit: Duration,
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
        let secret_key = STANDARD
            .decode(var("SECRET_KEY")?)
            .context("SECRET_KEY is not base64")?
            .try_into()
            .ok()
            .context("SECRET_KEY must be 32 bytes, base64-encoded")?;

        Ok(Self {
            // The cluster is IPv6-only; `[::]` also takes IPv4 on Linux.
            bind: var_or("BIND", "[::]:3000").parse().context("BIND")?,
            database_url: var("DATABASE_URL")?,
            public_url: var("PUBLIC_URL")?.trim_end_matches('/').to_owned(),
            oidc_issuer: var_or("OIDC_ISSUER", "https://id.berkeley.mt"),
            oidc_client_id: var_or("OIDC_CLIENT_ID", "typst"),
            oidc_client_secret: var("OIDC_CLIENT_SECRET")?,
            secret_key,
            data_dir: env::var_os("DATA_DIR").map_or_else(|| "data".into(), PathBuf::from),
            git_remote_base: var_or("GIT_REMOTE_BASE", "https://github.com/"),
            admin_group: optional("ADMIN_GROUP"),
            staff_group: optional("STAFF_GROUP"),
            github_app: optional("GITHUB_APP_ID").zip(optional("GITHUB_APP_PRIVATE_KEY")),
            group_recheck: seconds("GROUP_RECHECK_SECS", 300),
            live_timeout: seconds("LIVE_TIMEOUT_SECS", 30),
            typst_timeout: seconds("TYPST_TIMEOUT_SECS", 30),
            sync_interval: seconds("SYNC_INTERVAL_SECS", 30),
            idle_commit: seconds("IDLE_COMMIT_SECS", 300),
            git_timeout: seconds("GIT_TIMEOUT_SECS", 20),
            github_webhook_secret: optional("GITHUB_WEBHOOK_SECRET"),
            openrouter_api_key: optional("OPENROUTER_API_KEY"),
            openrouter_url: var_or("OPENROUTER_URL", "https://openrouter.ai/api/v1"),
            static_dir: env::var_os("STATIC_DIR").map(PathBuf::from),
        })
    }

    /// How long idle files wait for browsers that lost their connection, or the
    /// server, to say again which ones they keep.
    pub fn reconnect_time(&self) -> Duration {
        self.live_timeout.min(self.idle_commit)
    }

    pub fn secure_cookies(&self) -> bool {
        self.public_url.starts_with("https://")
    }
}

fn var(name: &str) -> Result<String> {
    env::var(name).with_context(|| format!("{name} is not set"))
}

fn var_or(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.into())
}

/// Set to nothing is the same as not set.
fn optional(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn seconds(name: &str, default: u64) -> Duration {
    let set = env::var(name).ok().and_then(|s| s.parse().ok());
    Duration::from_secs(set.unwrap_or(default))
}
