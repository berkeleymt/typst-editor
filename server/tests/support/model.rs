//! A stand-in for OpenRouter that remembers what it was sent.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};

#[derive(Clone)]
pub enum Behaviour {
    Says(String),
    Fails,
    Hangs,
}

#[derive(Clone)]
pub struct Model {
    pub url: String,
    state: Arc<Mutex<(Behaviour, Vec<Value>)>>,
}

impl Model {
    pub async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            state: Arc::new(Mutex::new((Behaviour::Fails, Vec::new()))),
        };
        let router = Router::new()
            .route("/chat/completions", post(complete))
            .with_state(model.clone());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        model
    }

    pub fn will(&self, behaviour: Behaviour) {
        self.state.lock().unwrap().0 = behaviour;
    }

    pub fn says(&self, reply: &str) {
        self.will(Behaviour::Says(reply.to_owned()));
    }

    /// The requests since the last call.
    pub fn asked(&self) -> Vec<Value> {
        std::mem::take(&mut self.state.lock().unwrap().1)
    }
}

async fn complete(
    State(model): State<Model>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    assert_eq!(headers["authorization"], "Bearer test-key");
    let behaviour = {
        let mut state = model.state.lock().unwrap();
        state.1.push(request);
        state.0.clone()
    };
    match behaviour {
        Behaviour::Says(reply) => {
            Json(json!({ "choices": [{ "message": { "role": "assistant", "content": reply } }] }))
                .into_response()
        }
        Behaviour::Fails => StatusCode::BAD_GATEWAY.into_response(),
        Behaviour::Hangs => {
            tokio::time::sleep(Duration::from_secs(60)).await;
            StatusCode::OK.into_response()
        }
    }
}
