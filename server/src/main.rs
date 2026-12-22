mod api;
mod auth;
mod collab;
mod config;
mod db;
mod git;
mod sync;
mod typst;

use std::sync::Arc;

use anyhow::Result;
use axum::Router;
use sqlx::PgPool;
use tower_http::{
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};

use crate::config::Config;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub db: PgPool,
    pub oidc: Arc<auth::Oidc>,
    pub repos: Arc<git::Repos>,
    pub collab: Arc<collab::Collab>,
    pub packages: Arc<typst::PackageCache>,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let config = Arc::new(Config::from_env()?);
    let db = db::connect(&config.database_url).await?;
    let oidc = Arc::new(auth::Oidc::discover(&config).await?);
    let github = match &config.github_app {
        Some((id, key)) => Some(Arc::new(git::github::GithubApp::new(id.clone(), key)?)),
        None => None,
    };
    let repos = git::Repos::new(
        config.data_dir.join("repos"),
        config.git_remote_base.clone(),
        github,
    );
    let state = AppState {
        config: config.clone(),
        db: db.clone(),
        oidc,
        repos,
        collab: collab::Collab::new(db.clone()),
        packages: Arc::new(typst::PackageCache::new(config.data_dir.join("packages"))),
    };

    tokio::spawn(async move {
        let mut hourly = tokio::time::interval(std::time::Duration::from_secs(3600));
        loop {
            hourly.tick().await;
            if let Err(e) = db::delete_expired_sessions(&db).await {
                tracing::warn!("deleting expired sessions: {e:#}");
            }
        }
    });

    // GitHub's webhook announces outside pushes right away; this catches any it misses.
    tokio::spawn({
        let state = state.clone();
        async move {
            let mut tick = tokio::time::interval(state.config.sync_interval);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                match db::workspaces_being_edited(&state.db).await {
                    Ok(workspaces) => {
                        for workspace in workspaces {
                            if let Err(e) = sync::workspace(&state, &workspace).await {
                                tracing::warn!(repo = %workspace.repo, "syncing: {e:#}");
                            }
                        }
                    }
                    Err(e) => tracing::warn!("listing workspaces to sync: {e:#}"),
                }
            }
        }
    });

    let mut app = Router::new().merge(api::routes()).merge(auth::routes());
    if let Some(dir) = &config.static_dir {
        // Client-side routes all load the app shell.
        let shell = ServeFile::new(dir.join("index.html"));
        app = app.fallback_service(ServeDir::new(dir).fallback(shell));
    }
    let app = app.layer(TraceLayer::new_for_http()).with_state(state);

    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    tracing::info!("listening on {}", config.bind);
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
        })
        .await?;
    Ok(())
}
