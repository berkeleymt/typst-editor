//! Changed files that are committed by themselves once nobody edits them.

mod support;

use std::time::{Duration, Instant};

use support::{App, Remote, eventually, model::Model};

const IDLE: Duration = Duration::from_secs(4);
const FILES: &[(&str, &str)] = &[
    ("style.typ", "#let gold = orange\n"),
    (
        "poster.typ",
        "#import \"style.typ\": gold\n#text(gold)[Owls]\n",
    ),
    ("plain.typ", "= Plain\n"),
];

async fn app(settings: &[(&str, &str)]) -> App {
    let idle = IDLE.as_secs().to_string();
    let all = [settings, &[("IDLE_COMMIT_SECS", idle.as_str())]].concat();
    App::start_with(&all).await
}

async fn has(remote: &Remote, path: &str, text: &str) -> bool {
    let has = eventually(async || remote.read(path).as_deref() == Some(text)).await;
    if !has {
        eprintln!("{path} has {:?}", remote.read(path));
    }
    has
}

/// Long enough for a file that can be committed to have been.
async fn a_while() {
    tokio::time::sleep(IDLE + Duration::from_secs(4)).await;
}

#[tokio::test]
async fn a_file_is_committed_once_nobody_edits_it() {
    let model = Model::start().await;
    let app = app(&[
        ("OPENROUTER_API_KEY", "test-key"),
        ("OPENROUTER_URL", model.url.as_str()),
    ])
    .await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    model.says("Say hello");

    let graces = grace.session("docs", &session.id);
    graces.write("plain.typ", "= Plain\nHi.\n").await.ok();
    let mut live = session.live().await;
    live.open("plain.typ").await;
    let mut last = Instant::now();
    // Someone who goes on typing isn't interrupted.
    for _ in 0..7 {
        live.append("plain.typ", "x").await;
        last = Instant::now();
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    assert_eq!(remote.log().len(), 1);

    assert!(has(&remote, "plain.typ", "= Plain\nHi.\nxxxxxxx").await);
    assert!(last.elapsed() >= IDLE);
    let log = remote.log();
    assert_eq!(log.len(), 2);
    assert!(
        log[0].message.starts_with("Say hello\n"),
        "{}",
        log[0].message
    );
    assert_eq!(log[0].author, "Ada");
    assert!(log[0].message.contains("Co-authored-by: Grace <"));
    assert!(eventually(async || session.changes().await.is_empty()).await);
}

#[tokio::test]
async fn a_file_that_does_not_compile_waits_without_holding_up_others() {
    let app = app(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    // One that is new, one that breaks another document, and one that is fine.
    session.write("new.typ", "#nothing\n").await.ok();
    session
        .write("style.typ", "#let amber = orange\n")
        .await
        .ok();
    session.write("plain.typ", "= Fine\n").await.ok();
    assert!(has(&remote, "plain.typ", "= Fine\n").await);
    assert_eq!(remote.log()[0].message.trim(), "Edit plain.typ");
    a_while().await;
    assert_eq!(remote.log().len(), 2);
    assert_eq!(remote.read("new.typ"), None);

    // Fixed, both files go in together, as neither works without the other.
    let fixed = "#import \"style.typ\": amber\n#text(amber)[Owls]\n";
    session.write("poster.typ", fixed).await.ok();
    assert!(has(&remote, "poster.typ", fixed).await);
    assert_eq!(remote.read("style.typ").unwrap(), "#let amber = orange\n");
    assert_eq!(remote.log()[0].message.trim(), "Edit 2 files");
    assert_eq!(session.changes().await, ["new.typ"]);
}

#[tokio::test]
async fn a_file_with_a_conflict_waits() {
    let app = app(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("plain.typ", "= Mine\n").await.ok();
    let theirs = remote.push("Outside", &[("plain.typ", "= Theirs\n")]);
    session.follows(theirs).await;
    a_while().await;
    assert_eq!(remote.log().len(), 2);
    assert_eq!(session.changes().await, ["plain.typ"]);
}

#[tokio::test]
async fn a_restart_does_not_forget_what_is_idle() {
    let mut app = app(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("plain.typ", "simple.typ").await.ok();
    app.restart().await;
    assert!(has(&remote, "simple.typ", "= Plain\n").await);
    assert_eq!(remote.log()[0].message.trim(), "Rename simple.typ");
}

#[tokio::test]
async fn an_edit_is_not_held_up_by_a_file_it_uses() {
    let app = app(&[]).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let edited = "#import \"style.typ\": gold\n#text(gold)[Barn owls]\n";
    session.write("poster.typ", edited).await.ok();
    session
        .write("style.typ", "#let amber = orange\n")
        .await
        .ok();
    assert!(has(&remote, "poster.typ", edited).await);
    a_while().await;
    assert_eq!(session.changes().await, ["style.typ"]);
    assert_eq!(remote.read("style.typ").unwrap(), "#let gold = orange\n");
}
