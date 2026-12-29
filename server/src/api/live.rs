//! A session's websocket.

use std::{collections::BTreeSet, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, header},
    response::Response,
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use uuid::Uuid;

use super::{ApiError, ctx, files::MAX_FILE_BYTES, session};
use crate::{
    AppState,
    auth::{
        self,
        perms::{self, Access, Action, Read, Role, Write},
    },
    collab::{Connection, Out},
    db::User,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/w/{workspace}/sessions/{session}/live", get(live))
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
/// a request after the page is gone, but not what a websocket is sending. Answers
/// with the files that are gone, for a page that is still there to keep their text.
async fn edits(
    State(state): State<AppState>,
    access: Access<Write>,
    Path((_, session_id)): Path<(String, Uuid)>,
    by: Query<By>,
    body: Bytes,
) -> Result<Json<Vec<Uuid>>, ApiError> {
    by.check(&access.user)?;
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    let ctx = ctx(session_id, &repo);
    let gone = state.collab.edits(&ctx, access.user, body.into()).await?;
    Ok(Json(gone))
}

/// The build a page came from, by the address of its script. Pages from before
/// they sent it can't connect.
#[derive(Deserialize)]
struct Build {
    build: String,
}

impl Build {
    /// Whether it is the one served now. In development Vite serves the app, and there is only one.
    async fn is_current(&self, state: &AppState) -> anyhow::Result<bool> {
        let Some(dir) = &state.config.static_dir else {
            return Ok(true);
        };
        let shell = tokio::fs::read_to_string(dir.join("index.html")).await?;
        Ok(shell.contains(&format!("\"{}\"", self.build)))
    }
}

/// Closes the websocket of a page from another build, which may not
/// understand this one's messages. `web/src/lib/live.ts` has the same number.
const UPDATED: u16 = 4001;

/// The session's websocket: live edits and cursors for the files a browser
/// has open, and a nudge whenever the file tree changes.
async fn live(
    State(state): State<AppState>,
    access: Access<Read>,
    Path((_, session_id)): Path<(String, Uuid)>,
    by: Query<By>,
    build: Query<Build>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    by.check(&access.user)?;
    // Browsers send cookies on cross-site websocket handshakes; only our own pages may connect.
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if origin != Some(state.config.public_url.as_str()) {
        return Err(ApiError::Forbidden);
    }
    if !build.is_current(&state).await? {
        return Ok(upgrade.on_upgrade(async |mut socket| {
            let frame = CloseFrame {
                code: UPDATED,
                reason: "updated".into(),
            };
            let _ = socket.send(Message::Close(Some(frame))).await;
        }));
    }
    let (_, repo, _) = session(&state, &access.workspace, session_id).await?;
    let can_edit = access.role >= Write::NEEDS;
    let connection = state
        .collab
        .join(&ctx(session_id, &repo), access.user.clone(), can_edit)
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

/// What else a browser says, as JSON.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum FromBrowser {
    /// It shows this file now, or none.
    Looking { file: Option<Uuid> },
    /// These files aren't to be committed by themselves: the person left them
    /// out of the next commit, is describing it, or has a change in them open.
    Keeping { files: BTreeSet<Uuid> },
}

async fn relay(socket: WebSocket, mut connection: Connection, timeout: Duration, allowed: Allowed) {
    let (mut to_browser, mut from_browser) = socket.split();
    let frames = connection.sender();
    let can_edit = allowed.role >= Write::NEEDS;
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
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str(text.as_str()) {
                            Ok(FromBrowser::Looking { file }) => frames.looking(file).await,
                            Ok(FromBrowser::Keeping { files }) if can_edit => connection.keep(files),
                            _ => {}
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
