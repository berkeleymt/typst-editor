//! Signing in, and who may do what.

mod support;

use std::time::Duration;

use reqwest::StatusCode;
use serde_json::json;
use support::{ADMINS, App, Person, STAFF};

/// Dex replaces its signing keys every few hours. Sign-ins and group
/// rechecks made after that must keep working without a restart.
#[tokio::test]
async fn signing_in_keeps_working_when_the_issuer_rotates_its_keys() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    assert_eq!(ada.get("/api/me").await.json()["name"], "Ada");

    app.idp.rotate_keys();

    let grace = app.staff("grace").await;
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

/// The issuer sends the Discord avatar as one more group. It is shown wherever
/// the person is, and gives no permission.
#[tokio::test]
async fn people_are_shown_with_their_discord_avatars() {
    let app = App::start().await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let url = "https://cdn.discordapp.com/avatars/1/a.png";
    let avatar = format!("discord:avatar:{url}");
    app.idp.person("ada", &[STAFF, &avatar]);
    let ada = app.sign_in("ada").await;

    let me = ada.get("/api/me").await.json();
    assert_eq!(me["avatar_url"], url);
    assert_eq!(me["groups"], json!([STAFF]));

    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    assert_eq!(session.view().await["edited_by"][0]["avatar_url"], url);
    session.commit("Mine").await.ok();
    let log = ada.get("/api/w/docs/log").await.json();
    assert_eq!(log["entries"][0]["author"]["avatar_url"], url);
    // The first commit's author never signed in here.
    assert_eq!(log["entries"][1]["author"]["avatar_url"], json!(null));

    // Taking it off at Discord takes it off here.
    app.idp.person("ada", &[STAFF]);
    let gone =
        support::eventually(async || ada.get("/api/me").await.json()["avatar_url"].is_null());
    assert!(gone.await, "Ada's old avatar stayed");
}

/// The server starts while the issuer is down. Whoever is signed in works on,
/// and once the issuer is back people can sign in without another restart.
#[tokio::test]
async fn the_server_starts_and_keeps_people_signed_in_while_the_issuer_is_down() {
    let mut app = App::start().await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    app.idp.set_down(true);
    app.restart().await;
    // Longer than between two rechecks of her groups, which can't be done.
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(1200)).await;
        ada.get("/api/me").await.expect(StatusCode::OK);
    }
    session.write("main.typ", "= Mine\n").await.ok();
    session.commit("Mine").await.ok();
    let login = format!("{}/auth/login?return_to=/w/docs", app.url);
    let sent_to = app.anonymous().redirect(&login).await;
    assert!(sent_to.starts_with("/login?error="), "{sent_to}");
    assert!(sent_to.ends_with("&return_to=%2Fw%2Fdocs"), "{sent_to}");

    app.idp.set_down(false);
    app.staff("grace").await;
    app.idp.person("ada", &[STAFF, ADMINS]);
    let rechecked = support::eventually(async || {
        let me = ada.get("/api/me").await.expect(StatusCode::OK).json();
        me["groups"].as_array().unwrap().iter().any(|g| g == ADMINS)
    });
    assert!(rechecked.await, "Ada's groups weren't read again");
}

/// An open editor is let go once its person may no longer do what it was
/// opened for, however that came about, and what it sends after is dropped.
#[tokio::test]
async fn losing_access_ends_an_open_editor() {
    let app = App::start().await;
    for sub in ["ada", "grace", "alan", "edsger"] {
        app.idp.person(sub, &[STAFF]);
    }
    app.workspace("w", &[("main.typ", "hello\n")]).await;
    app.set_role("w", "group", "readers", "view").await;
    let grace = app.sign_in("grace").await;
    let kept = grace.start_session("w").await;
    let mut graces = kept.live().await;
    graces.open("main.typ").await;

    let removed = app.sign_in("ada").await;
    let demoted = app.sign_in("alan").await;
    let signed_out = app.sign_in("edsger").await;
    let mut editors = Vec::new();
    for person in [&removed, &demoted, &signed_out] {
        let mut live = person.session("w", &kept.id).live().await;
        live.open("main.typ").await;
        editors.push(live);
    }

    app.idp.remove("ada");
    app.idp.person("alan", &["readers"]);
    signed_out.post("/auth/logout", json!({})).await.ok();
    for (live, how) in editors.iter_mut().zip(["removed", "demoted", "signed out"]) {
        assert!(
            live.cut_off().await,
            "the editor of someone {how} stayed open"
        );
    }

    // Someone demoted may come back to read, but not to edit.
    let mut reader = demoted.session("w", &kept.id).live().await;
    assert_eq!(reader.open("main.typ").await, "hello\n");
    reader.append("main.typ", "from a viewer").await;

    // Whoever still has access was never interrupted.
    graces.append("main.typ", "from grace").await;
    kept.saved("main.typ", "hello\nfrom grace").await;
    reader.listen(Duration::from_secs(1)).await;
    // Their browser mustn't take the edit for saved and forget it.
    assert_eq!(reader.unsent("main.typ"), 1);
}

/// Until their groups are due to be rechecked.
async fn due() {
    tokio::time::sleep(Duration::from_millis(1200)).await;
}

/// Several rechecks, so a token lost in the first would be noticed.
async fn stay_signed_in(people: &[&Person]) {
    for _ in 0..3 {
        due().await;
        for person in people {
            person.get("/api/me").await.expect(StatusCode::OK);
        }
    }
}

/// Rechecking someone's groups uses up their refresh token. Whatever happens
/// to the request that started it, they stay signed in everywhere.
#[tokio::test]
async fn a_group_recheck_never_signs_anyone_out() {
    let app = App::start().await;
    let laptop = app.staff("ada").await;
    let phone = app.sign_in("ada").await;

    // The tab closes while the issuer is answering.
    due().await;
    let held = app.idp.hold_refreshes().await;
    let before = app.idp.refreshes();
    tokio::select! {
        _ = laptop.get("/api/me") => panic!("answered without the issuer"),
        asked = support::eventually(async || app.idp.refreshes() > before) => assert!(asked),
    }
    drop(held);
    stay_signed_in(&[&laptop, &phone]).await;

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
    stay_signed_in(&[&phone]).await;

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
    stay_signed_in(&[&phone, &tablet]).await;
}

/// Each sign-in replaces the person's refresh token at the issuer. The one
/// kept must be the issuer's latest, or the next recheck signs them out.
#[tokio::test]
async fn signing_in_twice_at_once_keeps_both_signed_in() {
    let app = App::start().await;
    app.idp.person("ada", &[STAFF]);

    let hold = app.idp.hold_next_sign_in();
    let second = async {
        assert!(support::eventually(async || app.idp.is_holding_sign_in()).await);
        let release = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            drop(hold);
        };
        tokio::join!(app.sign_in("ada"), release).0
    };
    let (laptop, phone) = tokio::join!(app.sign_in("ada"), second);

    stay_signed_in(&[&laptop, &phone]).await;
}

/// A recheck that is refused because of a sign-in waits for that sign-in,
/// however long it takes.
#[tokio::test]
async fn a_slow_sign_in_keeps_other_browsers_signed_in() {
    let app = App::start().await;
    let laptop = app.staff("ada").await;

    let hold = app.idp.hold_next_sign_in();
    let recheck = async {
        assert!(support::eventually(async || app.idp.is_holding_sign_in()).await);
        let release = async {
            tokio::time::sleep(Duration::from_secs(4)).await;
            drop(hold);
        };
        let people = [&laptop];
        tokio::join!(stay_signed_in(&people), release);
    };
    let (phone, ()) = tokio::join!(app.sign_in("ada"), recheck);

    stay_signed_in(&[&laptop, &phone]).await;
}

/// The tab closes while the issuer is answering a sign-in.
#[tokio::test]
async fn a_sign_in_cut_short_keeps_other_browsers_signed_in() {
    let app = App::start().await;
    let laptop = app.staff("ada").await;

    let hold = app.idp.hold_next_sign_in();
    tokio::select! {
        _ = app.sign_in("ada") => panic!("signed in without the issuer"),
        held = support::eventually(async || app.idp.is_holding_sign_in()) => assert!(held),
    }
    drop(hold);

    stay_signed_in(&[&laptop]).await;
}
