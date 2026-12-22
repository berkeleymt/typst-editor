//! What the server's Typst compiler makes of a version of the workspace: PDFs,
//! and jumps between source and preview.

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use git2::Oid;
use serde::Deserialize;
use serde_json::json;

use super::{ApiError, browse::Version, clean_path};
use crate::{
    AppState,
    auth::perms::{Access, Read},
    git::RepoHandle,
    typst::{
        export,
        process::{self, Failure, Task},
    },
};

pub fn routes() -> Router<AppState> {
    let documents = Router::new()
        .route("/pdf", get(pdf))
        .route("/jump/source", post(jump_to_source))
        .route("/jump/page", post(jump_to_page))
        .route("/jump/prepare", post(prepare_jumps));
    Router::new()
        .nest("/api/w/{workspace}/history/{commit}", documents.clone())
        .nest("/api/w/{workspace}/sessions/{session}", documents)
}

#[derive(Deserialize)]
struct PdfQuery {
    /// The file to compile.
    main: String,
    /// The person's time zone, in minutes ahead of UTC, for dates in the document.
    #[serde(default)]
    utc_offset: i16,
}

/// The Typst compiler over the files at `commit`, for a process of its own.
fn typst_request(
    state: &AppState,
    (repo, commit): (RepoHandle, Oid),
    main: String,
    utc_offset: i16,
    task: Task,
) -> process::Request {
    process::Request {
        repo: repo.path().to_owned(),
        packages: state.packages.dir().to_owned(),
        job: process::Job {
            commit: commit.to_string(),
            main,
            utc_offset,
            task,
        },
    }
}

async fn jump<T: serde::de::DeserializeOwned>(
    state: &AppState,
    at: (RepoHandle, Oid),
    main: String,
    task: Task,
) -> Result<T, ApiError> {
    let request = typst_request(state, at, main, 0, task);
    Ok(process::ask(&request, state.config.typst_timeout).await?)
}

impl From<Failure> for ApiError {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Document(diagnostics) => Self::Unprocessable(json!({
                "error": "the document has errors",
                "diagnostics": diagnostics,
            })),
            Failure::Limit(message) => Self::Unprocessable(json!({
                "error": message,
                "diagnostics": [],
            })),
            Failure::Other(e) => e.into(),
        }
    }
}

/// A version of the workspace compiled to PDF by the server.
async fn pdf(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = version.files(&state, &access.workspace).await?;
    let main = clean_path(&query.main)?;
    let name = main.rsplit('/').next().unwrap_or(&main);
    let name = name.strip_suffix(".typ").unwrap_or(name).to_owned();
    let request = typst_request(&state, at, main, query.utc_offset, Task::Pdf);
    let made = process::pdf(&request, state.config.typst_timeout).await;
    let bytes = match made.map_err(ApiError::from) {
        // A PDF is opened in a tab of its own, so its problems are for a person to read there.
        Err(ApiError::Unprocessable(details)) => {
            return Ok(
                (StatusCode::UNPROCESSABLE_ENTITY, problems(&name, &details)).into_response(),
            );
        }
        made => made?,
    };
    let headers = [
        (header::CONTENT_TYPE, "application/pdf".to_owned()),
        (header::CONTENT_DISPOSITION, disposition(&name)),
    ];
    Ok((headers, bytes).into_response())
}

/// Why there is no PDF, as plain text.
fn problems(name: &str, details: &serde_json::Value) -> String {
    let text = |value: &serde_json::Value| value.as_str().unwrap_or_default().to_owned();
    let mut lines = vec![format!(
        "Couldn't make {name}.pdf: {}.",
        text(&details["error"])
    )];
    for problem in details["diagnostics"].as_array().into_iter().flatten() {
        let place = match (problem["path"].as_str(), problem["line"].as_u64()) {
            (Some(path), Some(line)) => format!("{path}, line {line}: "),
            (Some(path), None) => format!("{path}: "),
            _ => String::new(),
        };
        lines.push(format!("\n{place}{}", text(&problem["message"])));
        for hint in problem["hints"].as_array().into_iter().flatten() {
            lines.push(format!("  Hint: {}", text(hint)));
        }
    }
    lines.join("\n") + "\n"
}

/// Shows the PDF in the browser, to be saved as `name`.
fn disposition(name: &str) -> String {
    // Browsers use `filename*`, which can have any letters; `filename` is for anything older.
    let plain: String = name
        .chars()
        .filter(|c| (c.is_ascii_graphic() || *c == ' ') && *c != '"' && *c != '\\')
        .collect();
    let plain = match plain.trim() {
        "" => "document",
        plain => plain,
    };
    let full = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
    format!("inline; filename=\"{plain}.pdf\"; filename*=UTF-8''{full}.pdf")
}

#[derive(Deserialize)]
struct JumpToSource {
    main: String,
    #[serde(flatten)]
    place: export::PagePlace,
}

/// A click in the preview: which source produced what is there.
async fn jump_to_source(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = version.files(&state, &access.workspace).await?;
    let main = clean_path(&request.main)?;
    let found = jump(&state, at, main, Task::SourceAt(request.place)).await?;
    Ok(Json(found))
}

#[derive(Deserialize)]
struct JumpToPage {
    main: String,
    #[serde(flatten)]
    place: export::SourcePlace,
}

/// The cursor in the editor: where that text is on the pages.
async fn jump_to_page(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Json(mut request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = version.files(&state, &access.workspace).await?;
    let main = clean_path(&request.main)?;
    request.place.path = clean_path(&request.place.path)?;
    let found = jump(&state, at, main, Task::PageOf(request.place)).await?;
    Ok(Json(found))
}

#[derive(Deserialize)]
struct PrepareJumps {
    main: String,
}

/// Someone may be about to click in the preview: compiles it ahead of that.
async fn prepare_jumps(
    State(state): State<AppState>,
    access: Access<Read>,
    Path(version): Path<Version>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = version.files(&state, &access.workspace).await?;
    let main = clean_path(&request.main)?;
    match jump::<()>(&state, at, main, Task::Prepare).await {
        // The preview already shows what is wrong with the document.
        Ok(()) | Err(ApiError::Unprocessable(_)) => Ok(StatusCode::NO_CONTENT),
        Err(e) => Err(e),
    }
}
