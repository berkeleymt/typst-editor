//! Fonts and packages for the browser's Typst compiler.

use std::{collections::HashMap, io::Write, sync::OnceLock};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, header},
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
        .route("/api/typst/fonts", get(font_names))
        .route("/api/typst/fonts/{name}", get(font))
        .route("/api/typst/emoji-font", get(emoji_font_name))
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

/// Which of the fonts is the one for emoji. It is as large as all the others
/// together, so the browser shows the pages before it has it.
async fn emoji_font_name(_: CurrentUser) -> Json<&'static str> {
    Json(typst::emoji_font_name())
}

async fn font(
    _: CurrentUser,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (name, font) = typst::named_fonts()
        .iter()
        .find(|(n, _)| *n == name)
        .ok_or(ApiError::NotFound)?;
    let about = [
        FOREVER,
        (header::CONTENT_TYPE, "font/otf"),
        (header::VARY, "accept-encoding"),
    ];
    if !accepts_brotli(&headers) {
        return Ok((about, *font).into_response());
    }
    let compressed = tokio::task::spawn_blocking(|| compressed(name, font))
        .await
        .map_err(anyhow::Error::from)?;
    Ok((about, [(header::CONTENT_ENCODING, "br")], compressed).into_response())
}

fn accepts_brotli(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|coding| {
            let (name, weight) = coding.split_once(';').unwrap_or((coding, ""));
            let refused = weight
                .trim()
                .strip_prefix("q=")
                .and_then(|q| q.parse().ok())
                == Some(0.0);
            name.trim() == "br" && !refused
        })
}

/// A bundled font compressed with Brotli, once: it takes long enough to hold up other requests.
fn compressed(name: &'static str, font: &'static [u8]) -> Bytes {
    static FONTS: OnceLock<HashMap<&str, OnceLock<Bytes>>> = OnceLock::new();
    let fonts = FONTS.get_or_init(|| {
        let names = typst::named_fonts().iter();
        names
            .map(|(name, _)| (name.as_str(), OnceLock::new()))
            .collect()
    });
    fonts[name]
        .get_or_init(|| {
            let mut writer = brotli::CompressorWriter::new(Vec::new(), 4096, 5, 22);
            writer.write_all(font).expect("writing to memory");
            writer.into_inner().into()
        })
        .clone()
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
