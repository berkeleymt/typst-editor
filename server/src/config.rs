use std::{env, net::SocketAddr, path::PathBuf};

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
