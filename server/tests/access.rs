//! Signing in, and who may do what.

mod support;

use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;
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

/// Rechecking someone's groups uses up their refresh token. Whatever happens
/// to the request that started it, they stay signed in everywhere.
#[tokio::test]
async fn a_group_recheck_never_signs_anyone_out() {
    let app = App::start().await;
    app.idp.person("ada", &[STAFF]);
    let laptop = app.sign_in("ada").await;
    let phone = app.sign_in("ada").await;
    let due = || tokio::time::sleep(Duration::from_millis(1200));
    // Several rechecks, so a token lost in the first would be noticed.
    let still_in = async |people: &[&support::Person]| {
        for _ in 0..3 {
            due().await;
            for person in people {
                person.get("/api/me").await.expect(StatusCode::OK);
            }
        }
    };

    // The tab closes while the issuer is answering.
    due().await;
    let held = app.idp.hold_refreshes().await;
    let before = app.idp.refreshes();
    tokio::select! {
        _ = laptop.get("/api/me") => panic!("answered without the issuer"),
        asked = support::eventually(async || app.idp.refreshes() > before) => assert!(asked),
    }
    drop(held);
    still_in(&[&laptop, &phone]).await;

    // Signing out on one device while it is.
    due().await;
    let held = app.idp.hold_refreshes().await;
    let before = app.idp.refreshes();
    let recheck = async { laptop.get("/api/me").await };
    let sign_out = async {
        assert!(support::eventually(async || app.idp.refreshes() > before).await);
        laptop.post("/auth/logout", json!({})).await.ok();
        drop(held);
    };
    tokio::join!(recheck, sign_out);
    still_in(&[&phone]).await;

    // Signing in on another device while it is.
    due().await;
    let held = app.idp.hold_refreshes().await;
    let before = app.idp.refreshes();
    let recheck = async { phone.get("/api/me").await };
    let sign_in = async {
        assert!(support::eventually(async || app.idp.refreshes() > before).await);
        let tablet = app.sign_in("ada").await;
        drop(held);
        tablet
    };
    let (_, tablet) = tokio::join!(recheck, sign_in);
    still_in(&[&phone, &tablet]).await;
}
