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

use std::{path::Path, sync::Arc, time::Duration};

use anyhow::Result;
use axum::{
    Router,
    http::{HeaderValue, header},
};
use sqlx::PgPool;
use tokio::{
    signal::unix::{SignalKind, signal},
    time::MissedTickBehavior,
};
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
    /// Held from asking the issuer for a new session's tokens until they are saved.
    pub signing_in: Arc<tokio::sync::Mutex<()>>,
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
    let oidc = Arc::new(auth::Oidc::new(&config)?);
    let github = config
        .github_app
        .as_ref()
        .map(|(id, key)| git::github::GithubApp::new(id.clone(), key, config.git_timeout))
        .transpose()?
        .map(Arc::new);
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
        signing_in: Arc::default(),
        repos,
        collab: collab::Collab::new(db.clone(), config.reconnect_time()),
        packages: Arc::new(typst::PackageCache::new(config.data_dir.join("packages"))),
        drafter: config
            .openrouter_api_key
            .clone()
            .map(|key| Arc::new(drafts::Drafter::new(&config.openrouter_url, key))),
    };

    tokio::spawn(delete_expired_sessions(db));
    // GitHub's webhook announces outside pushes right away; this catches any it misses.
    tokio::spawn(sync_being_edited(state.clone()));
    tokio::spawn(api::commit_idle_files(state.clone()));

    let mut app = Router::new().merge(api::routes()).merge(auth::routes());
    if let Some(dir) = &config.static_dir {
        app = with_web_app(app, dir);
    }
    let app = app.layer(TraceLayer::new_for_http()).with_state(state);

    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    tracing::info!("listening on {}", config.bind);
    axum::serve(listener, app)
        .with_graceful_shutdown(asked_to_stop())
        .await?;
    Ok(())
}

async fn delete_expired_sessions(db: PgPool) {
    let mut hourly = tokio::time::interval(Duration::from_secs(3600));
    loop {
        hourly.tick().await;
        if let Err(e) = db::delete_expired_sessions(&db).await {
            tracing::warn!("deleting expired sessions: {e:#}");
        }
    }
}

async fn sync_being_edited(state: AppState) {
    let mut tick = tokio::time::interval(state.config.sync_interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let workspaces = match db::workspaces_being_edited(&state.db).await {
            Ok(workspaces) => workspaces,
            Err(e) => {
                tracing::warn!("listing workspaces to sync: {e:#}");
                continue;
            }
        };
        // Together, so one slow remote doesn't hold up the others.
        let syncs = workspaces.iter().map(async |workspace| {
            if let Err(e) = sync::workspace(&state, workspace).await {
                tracing::warn!(repo = %workspace.repo, "syncing: {e:#}");
            }
        });
        futures_util::future::join_all(syncs).await;
    }
}

/// Serves the built web app in `dir` for every address that `app` doesn't have.
fn with_web_app(app: Router<AppState>, dir: &Path) -> Router<AppState> {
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
    app.nest_service("/assets", assets).fallback_service(rest)
}

/// Resolves on Ctrl-C or SIGTERM.
async fn asked_to_stop() {
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}
