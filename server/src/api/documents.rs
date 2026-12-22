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
use uuid::Uuid;

use super::{
    ApiError,
    browse::{commit_now, session_now},
    clean_path,
};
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
    Router::new()
        .route("/api/w/{workspace}/history/{commit}/pdf", get(pdf_at))
        .route(
            "/api/w/{workspace}/history/{commit}/jump/source",
            post(jump_to_source_at),
        )
        .route(
            "/api/w/{workspace}/history/{commit}/jump/page",
            post(jump_to_page_at),
        )
        .route(
            "/api/w/{workspace}/history/{commit}/jump/prepare",
            post(prepare_jumps_at),
        )
        .route("/api/w/{workspace}/sessions/{session}/pdf", get(export_pdf))
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/source",
            post(jump_to_source),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/page",
            post(jump_to_page),
        )
        .route(
            "/api/w/{workspace}/sessions/{session}/jump/prepare",
            post(prepare_jumps),
        )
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

/// The session as it is right now, compiled to PDF by the server.
async fn export_pdf(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    pdf(&state, at, &query).await
}

async fn pdf_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Query(query): Query<PdfQuery>,
) -> Result<Response, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    pdf(&state, at, &query).await
}

async fn pdf(
    state: &AppState,
    at: (RepoHandle, Oid),
    query: &PdfQuery,
) -> Result<Response, ApiError> {
    let main = clean_path(&query.main)?;
    let name = main.rsplit('/').next().unwrap_or(&main);
    let name = name.strip_suffix(".typ").unwrap_or(name).to_owned();
    let request = typst_request(state, at, main, query.utc_offset, Task::Pdf);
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
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    source_place(&state, at, request).await
}

async fn jump_to_source_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<JumpToSource>,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    source_place(&state, at, request).await
}

async fn source_place(
    state: &AppState,
    at: (RepoHandle, Oid),
    request: JumpToSource,
) -> Result<Json<Option<export::SourcePlace>>, ApiError> {
    let main = clean_path(&request.main)?;
    let place = request.place;
    Ok(Json(jump(state, at, main, Task::SourceAt(place)).await?))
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
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    page_place(&state, at, request).await
}

async fn jump_to_page_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<JumpToPage>,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    page_place(&state, at, request).await
}

async fn page_place(
    state: &AppState,
    at: (RepoHandle, Oid),
    mut request: JumpToPage,
) -> Result<Json<Option<export::PagePlace>>, ApiError> {
    let main = clean_path(&request.main)?;
    request.place.path = clean_path(&request.place.path)?;
    let place = request.place;
    Ok(Json(jump(state, at, main, Task::PageOf(place)).await?))
}

#[derive(Deserialize)]
struct PrepareJumps {
    main: String,
}

/// Someone may be about to click in the preview: compiles it ahead of that.
async fn prepare_jumps(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = session_now(&state, &access.workspace, session_id).await?;
    prepare(&state, at, request).await
}

async fn prepare_jumps_at(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, commit)): Path<(String, String)>,
    Json(request): Json<PrepareJumps>,
) -> Result<StatusCode, ApiError> {
    let at = commit_now(&state, &access.workspace, &commit).await?;
    prepare(&state, at, request).await
}

async fn prepare(
    state: &AppState,
    at: (RepoHandle, Oid),
    request: PrepareJumps,
) -> Result<StatusCode, ApiError> {
    let main = clean_path(&request.main)?;
    match jump::<()>(state, at, main, Task::Prepare).await {
        // The preview already shows what is wrong with the document.
        Ok(()) | Err(ApiError::Unprocessable(_)) => Ok(StatusCode::NO_CONTENT),
        Err(e) => Err(e),
    }
}
