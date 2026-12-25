mod api;
mod auth;
mod collab;
mod config;
mod db;
mod drafts;
mod git;
mod open_commit;
mod sync;
mod typst;

use std::sync::Arc;

use anyhow::Result;
use axum::Router;
use axum::http::{HeaderValue, header};
use sqlx::PgPool;
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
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
    pub drafter: Option<Arc<drafts::Drafter>>,
}

fn main() -> Result<()> {
    let mut args = std::env::args_os();
    if args
        .nth(1)
        .is_some_and(|arg| arg == typst::process::COMMAND)
    {
        return typst::process::main(args);
    }
    serve()
}

#[tokio::main]
async fn serve() -> Result<()> {
    tracing_subscriber::fmt::init();

    let config = Arc::new(Config::from_env()?);
    git::set_remote_timeout(config.git_timeout)?;
    let oidc = Arc::new(auth::Oidc::discover(&config).await?);
    let github = match &config.github_app {
        Some((id, key)) => Some(Arc::new(git::github::GithubApp::new(
            id.clone(),
            key,
            config.git_timeout,
        )?)),
        None => None,
    };
    let repos = git::Repos::new(
        config.data_dir.join("repos"),
        config.git_remote_base.clone(),
        github,
    );
    let db = db::connect(&config.database_url, &repos).await?;
    open_commit::remove_unused(&db, &repos).await?;
    let state = AppState {
        config: config.clone(),
        db: db.clone(),
        oidc,
        repos,
        collab: collab::Collab::new(db.clone()),
        packages: Arc::new(typst::PackageCache::new(config.data_dir.join("packages"))),
        drafter: config
            .openrouter_api_key
            .clone()
            .map(|key| Arc::new(drafts::Drafter::new(&config.openrouter_url, key))),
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
                        // Together, so one slow remote doesn't hold up the others.
                        let syncs = workspaces.iter().map(async |workspace| {
                            if let Err(e) = sync::workspace(&state, workspace).await {
                                tracing::warn!(repo = %workspace.repo, "syncing: {e:#}");
                            }
                        });
                        futures_util::future::join_all(syncs).await;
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
        // Files under /assets have their contents' hash in the name; everything
        // else (the shell, the service worker) is checked with the server each time.
        let assets = tower::ServiceBuilder::new()
            .layer(SetResponseHeaderLayer::overriding(
                header::CACHE_CONTROL,
                |response: &axum::http::Response<_>| {
                    // A missing file must not be remembered as missing.
                    response
                        .status()
                        .is_success()
                        .then(|| HeaderValue::from_static("public, max-age=31536000, immutable"))
                },
            ))
            .service(ServeDir::new(dir.join("assets")).precompressed_br());
        let rest = tower::ServiceBuilder::new()
            .layer(SetResponseHeaderLayer::overriding(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache"),
            ))
            .service(ServeDir::new(dir).fallback(shell));
        app = app.nest_service("/assets", assets).fallback_service(rest);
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
