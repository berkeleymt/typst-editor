//! A session's websocket.

use std::time::Duration;

use axum::{
    Router,
    body::Bytes,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, clean_path, ctx, files::MAX_FILE_BYTES, session};
use crate::{
    AppState,
    auth::{
        self,
        perms::{self, Access, Read, Role, Write},
    },
    collab::{Connection, Names, Out},
    db::User,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/w/{workspace}/sessions/{session}/live",
            get(
                async |state, access: Access<Read>, path, by: Query<By>, headers, upgrade| {
                    by.check(&access.user)?;
                    live(state, access, path, headers, upgrade, Names::Ids).await
                },
            ),
        )
        // For tabs from before documents were known by their ids.
        .route(
            "/api/w/{workspace}/sessions/{session}/ws",
            get(async |state, access, path, headers, upgrade| {
                live(state, access, path, headers, upgrade, Names::Paths).await
            }),
        )
        .route("/api/w/{workspace}/sessions/{session}/edits", post(edits))
}

/// Who typed the edits, as far as the page knows: someone else may have signed
/// in in another tab since, and these must not go out as theirs.
#[derive(Deserialize)]
struct By {
    person: String,
}

impl By {
    fn check(&self, user: &User) -> Result<(), ApiError> {
        if self.person == user.id {
            Ok(())
        } else {
            Err(ApiError::Forbidden)
        }
    }
}

/// What a page that is going away couldn't be sure had arrived: browsers finish
/// a request after the page is gone, but not what a websocket is sending.
async fn edits(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    by: Query<By>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    by.check(&access.user)?;
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let ctx = ctx(&session, &repo);
    state.collab.edits(&ctx, access.user, body.into()).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The session's websocket: live edits and cursors for the files a browser
/// has open, and a nudge whenever the file tree changes.
async fn live(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    names: Names,
) -> Result<Response, ApiError> {
    // Browsers send cookies on cross-site websocket handshakes; only our own pages may connect.
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if origin != Some(state.config.public_url.as_str()) {
        return Err(ApiError::Forbidden);
    }
    let (session, repo, _) = session(&state, &access.workspace, session_id).await?;
    let can_edit = access.role >= Role::Edit;
    let connection = state
        .collab
        .join(&ctx(&session, &repo), access.user.clone(), can_edit, names)
        .await?;
    let still = Allowed {
        state: state.clone(),
        headers,
        user_id: access.user.id,
        workspace_id: access.workspace.id,
        role: access.role,
    };
    let timeout = state.config.live_timeout;
    Ok(upgrade
        .max_message_size(MAX_FILE_BYTES)
        .on_upgrade(move |socket| relay(socket, connection, timeout, still)))
}

/// How often an open websocket checks that its person may still be there.
const ACCESS_RECHECK: Duration = Duration::from_secs(5);

/// What a websocket was opened with, to check again while it stays open.
struct Allowed {
    state: AppState,
    headers: HeaderMap,
    user_id: String,
    workspace_id: Uuid,
    role: Role,
}

impl Allowed {
    /// Resolves once access is lost. Checks in a task of its own, so a slow
    /// identity provider doesn't hold up typing and a closing socket doesn't
    /// cut a group recheck short.
    fn watch(self) -> tokio::sync::oneshot::Receiver<()> {
        let (mut lost, lost_access) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(ACCESS_RECHECK) => {}
                    _ = lost.closed() => return,
                }
                if !self.still().await {
                    let _ = lost.send(());
                    return;
                }
            }
        });
        lost_access
    }

    /// Whether the same person is still signed in with at least the same
    /// role. A browser that lost some access reconnects and is let in with
    /// what it has now, if anything.
    async fn still(&self) -> bool {
        let user = match auth::signed_in(&self.state, &self.headers).await {
            Ok(Some(user)) if user.id == self.user_id => user,
            Ok(_) => return false,
            // Unknown, as during a database outage: keep the socket.
            Err(_) => return true,
        };
        match perms::role(&self.state.db, &user, self.workspace_id).await {
            Ok(role) => role.is_some_and(|role| role >= self.role),
            Err(_) => true,
        }
    }
}

/// A browser's heartbeat and the answer to it. A socket alone can take
/// minutes to notice that the network went away, in either direction.
const PING: &str = "ping";

const PONG: &str = "pong";

/// A browser asking whether its edits arrived. Unlike a heartbeat, which must
/// be answered at once, this waits its turn behind them.
const RECEIVED: &str = "received?";

/// What else a browser says, as JSON.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum FromBrowser {
    /// It shows this file now, or none.
    Looking { path: Option<String> },
}

async fn relay(socket: WebSocket, mut connection: Connection, timeout: Duration, allowed: Allowed) {
    let (mut to_browser, mut from_browser) = socket.split();
    let frames = connection.sender();
    let mut heard = tokio::time::Instant::now();
    let mut lost_access = allowed.watch();
    loop {
        tokio::select! {
            _ = &mut lost_access => {
                let _ = to_browser.send(Message::Close(None)).await;
                break;
            }
            out = connection.out.recv() => {
                let message = match out {
                    Some(Out::Binary(bytes)) => Message::Binary(bytes.into()),
                    Some(Out::Text(text)) => Message::Text(text.into_owned().into()),
                    // The session dropped this browser (closed, or it fell behind).
                    None => break,
                };
                if to_browser.send(message).await.is_err() {
                    break;
                }
            }
            message = from_browser.next() => {
                heard = tokio::time::Instant::now();
                match message {
                    Some(Ok(Message::Binary(bytes))) => frames.send(bytes.to_vec()).await,
                    Some(Ok(Message::Text(text))) if text.as_str() == PING => {
                        if to_browser.send(Message::Text(PONG.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(text))) if text.as_str() == RECEIVED => {
                        frames.confirm().await;
                    }
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(FromBrowser::Looking { path }) = serde_json::from_str(text.as_str()) {
                            frames.looking(path.and_then(|p| clean_path(&p).ok())).await;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            },
            // Gone without a goodbye: leave, so others stop seeing their cursor.
            _ = tokio::time::sleep_until(heard + timeout) => break,
        }
    }
}
