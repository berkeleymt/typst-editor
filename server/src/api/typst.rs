//! Fonts and packages for the browser's Typst compiler.

use axum::{
    Json, Router,
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
    routing::get,
};

use super::ApiError;
use crate::{AppState, auth::CurrentUser, typst};

const FOREVER: (header::HeaderName, &str) = (
    header::CACHE_CONTROL,
    "private, max-age=31536000, immutable",
);

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/typst/fonts", get(font_count))
        .route("/api/typst/fonts/{index}", get(font))
        .route("/api/typst/packages/preview/{archive}", get(package))
}

/// How many fonts there are; the browser then fetches each by index.
async fn font_count(_: CurrentUser) -> Json<usize> {
    Json(typst::fonts().len())
}

async fn font(_: CurrentUser, Path(index): Path<usize>) -> Result<Response, ApiError> {
    let font = typst::fonts()
        .get(index)
        .copied()
        .ok_or(ApiError::NotFound)?;
    Ok(([FOREVER, (header::CONTENT_TYPE, "font/otf")], font).into_response())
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
