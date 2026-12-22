//! Signing in, and who may do what.

mod support;

use reqwest::StatusCode;
use support::{ADMINS, App, STAFF};

/// Dex replaces its signing keys every few hours. Sign-ins and group
/// rechecks made after that must keep working without a restart.
#[tokio::test]
async fn signing_in_keeps_working_when_the_issuer_rotates_its_keys() {
    let app = App::start().await;
    app.idp.person("ada", &[STAFF]);
    app.idp.person("grace", &[STAFF]);
    let ada = app.sign_in("ada").await;
    assert_eq!(ada.get("/api/me").await.json()["name"], "Ada");

    app.idp.rotate_keys();

    let grace = app.sign_in("grace").await;
    assert_eq!(grace.get("/api/me").await.json()["name"], "Grace");

    // Ada's groups are read again with a token signed by the new key.
    app.idp.person("ada", &[STAFF, ADMINS]);
    let promoted = support::eventually(async || {
        let me = ada.get("/api/me").await.expect(StatusCode::OK).json();
        me["groups"]
            .as_array()
            .is_some_and(|g| g.iter().any(|g| g == ADMINS))
    })
    .await;
    assert!(promoted, "Ada's new group never showed up");
}
