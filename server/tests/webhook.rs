//! What GitHub sends when someone pushes.

mod support;

use hmac::{Hmac, KeyInit, Mac};
use reqwest::StatusCode;
use serde_json::json;
use support::{App, WEBHOOK_SECRET};

/// A push of many files lists them all, which can take megabytes.
#[tokio::test]
async fn a_large_push_is_accepted() {
    let app = App::start().await;
    app.workspace("w", &[("main.typ", "hello\n")]).await;
    let files: Vec<String> = (0..100_000)
        .map(|i| format!("problems/a-rather-long-name-{i}.typ"))
        .collect();
    let push = json!({
        "repository": { "full_name": "bmt/w" },
        "commits": [{ "added": files }],
    })
    .to_string();
    assert!(push.len() > 3 << 20);

    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(WEBHOOK_SECRET.as_bytes()).unwrap();
    mac.update(push.as_bytes());
    let signature = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    let answer = reqwest::Client::new()
        .post(format!("{}/api/github/webhook", app.url))
        .header("x-github-event", "push")
        .header("x-hub-signature-256", signature)
        .body(push)
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status(), StatusCode::ACCEPTED);
}
