//! Fonts and packages for the browser's Typst compiler.

use axum::{
    Json, Router,
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
    routing::get,
};
use tower_http::compression::CompressionLayer;

use super::ApiError;
use crate::{AppState, auth::CurrentUser, typst};

const FOREVER: (header::HeaderName, &str) = (
    header::CACHE_CONTROL,
    "private, max-age=31536000, immutable",
);

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/typst/fonts", get(font_names))
        .route(
            "/api/typst/fonts/{name}",
            get(font).layer(CompressionLayer::new()),
        )
        .route("/api/typst/packages/preview/{archive}", get(package))
}

/// The names of the fonts; the browser then fetches each by name.
async fn font_names(_: CurrentUser) -> Json<Vec<&'static str>> {
    Json(
        typst::named_fonts()
            .iter()
            .map(|(name, _)| name.as_str())
            .collect(),
    )
}

async fn font(_: CurrentUser, Path(name): Path<String>) -> Result<Response, ApiError> {
    let (_, font) = typst::named_fonts()
        .iter()
        .find(|(n, _)| *n == name)
        .ok_or(ApiError::NotFound)?;
    Ok(([FOREVER, (header::CONTENT_TYPE, "font/otf")], *font).into_response())
}

/// A Typst Universe package, fetched once and then served from disk.
async fn package(
    State(state): State<AppState>,
    _: CurrentUser,
    Path(archive): Path<String>,
) -> Result<Response, ApiError> {
    let (name, version) = typst::parse_archive_name(&archive).ok_or(ApiError::NotFound)?;
    let bytes = state
        .packages
        .archive(name, version)
        .await?
        .ok_or(ApiError::NotFound)?;
    // A published version never changes.
    Ok(([FOREVER, (header::CONTENT_TYPE, "application/gzip")], bytes).into_response())
}
