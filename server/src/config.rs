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
