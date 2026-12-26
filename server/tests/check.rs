//! Which documents a commit would break.

mod support;

use serde_json::{Value, json};
use support::{App, STAFF, Session};

const FILES: &[(&str, &str)] = &[
    ("lib/colors.typ", "#let gold = orange\n"),
    (
        "lib/style.typ",
        "#import \"colors.typ\": gold\n#let note(body) = text(gold, body)\n",
    ),
    (
        "handbook.typ",
        "#import \"lib/style.typ\": note\n#note[Badgers]\n",
    ),
    (
        "poster.typ",
        "#import \"lib/colors.typ\": gold\n#text(gold)[Owls]\n",
    ),
    (
        "old.typ",
        "#import \"lib/colors.typ\": silver\n#text(silver)[Never worked]\n",
    ),
    ("plain.typ", "= Plain\n"),
];

async fn check(session: &Session<'_>, paths: &[&str]) -> Value {
    check_ids(session, session.ids(paths).await).await
}

async fn check_ids(session: &Session<'_>, ids: Value) -> Value {
    let url = format!("{}/check", session.path);
    let answer = session.person.post(&url, json!({ "files": ids })).await;
    answer.json()
}

fn broken(checked: &Value) -> Vec<&str> {
    let documents = checked["broken"].as_array().unwrap();
    documents
        .iter()
        .map(|d| d["path"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn documents_that_a_commit_would_break_are_found() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;

    // One that didn't compile before isn't this change's doing.
    session
        .write("lib/colors.typ", "#let amber = orange\n")
        .await
        .ok();
    let checked = check(&session, &["lib/colors.typ"]).await;
    assert_eq!(
        broken(&checked),
        ["handbook.typ", "lib/style.typ", "poster.typ"]
    );
    assert_eq!(checked["unchecked"], 0);
    let error = &checked["broken"][2]["error"];
    assert_eq!(error["path"], "poster.typ");
    assert_eq!(error["line"], 1);
    assert_eq!(error["message"], "unresolved import");

    // What isn't chosen isn't on the default branch either, so fixing the poster here doesn't help it.
    let fixed = "#import \"lib/colors.typ\": amber\n#text(amber)[Owls]\n";
    session.write("poster.typ", fixed).await.ok();
    let without = check(&session, &["lib/colors.typ"]).await;
    assert!(broken(&without).contains(&"poster.typ"), "{without}");
    let with = check(&session, &["lib/colors.typ", "poster.typ"]).await;
    assert_eq!(broken(&with), ["handbook.typ", "lib/style.typ"]);
    let only_poster = check(&session, &["poster.typ"]).await;
    assert_eq!(broken(&only_poster), ["poster.typ"]);

    assert_eq!(broken(&check(&session, &["plain.typ"]).await), [""; 0]);
    assert_eq!(remote.log().len(), 1);
}

#[tokio::test]
async fn deleting_a_file_breaks_what_uses_it() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("lib/style.typ").await.ok();
    let checked = check(&session, &["lib/style.typ"]).await;
    assert_eq!(broken(&checked), ["handbook.typ"]);
}

#[tokio::test]
async fn what_the_default_branch_has_is_checked() {
    let app = App::start().await;
    let files = [
        (
            "style.typ",
            "#let gold = orange\n\n\n\n\n#let footer = [Owls]\n",
        ),
        ("page.typ", "#import \"style.typ\": footer\n#footer\n"),
        ("poster.typ", "= Poster\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let renamed = "#let amber = orange\n\n\n\n\n#let footer = [Owls]\n";
    session.write("style.typ", renamed).await.ok();
    session.write("poster.typ", "= My poster\n").await.ok();
    assert_eq!(broken(&check(&session, &["style.typ"]).await), [""; 0]);

    // Each side works on its own, but not the two together.
    remote.push(
        "Use gold",
        &[
            (
                "style.typ",
                "#let gold = orange\n\n\n\n\n#let footer = text(gold)[Owls]\n",
            ),
            (
                "poster.typ",
                "#import \"style.typ\": gold\n#text(gold)[Poster]\n",
            ),
        ],
    );
    ada.get("/api/w/docs/main").await.ok();
    let checked = check(&session, &["style.typ"]).await;
    assert_eq!(broken(&checked), ["page.typ", "poster.typ", "style.typ"]);
}

#[tokio::test]
async fn a_moved_document_is_checked_under_its_new_name() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("poster.typ", "old/poster.typ").await.ok();
    session.rename("plain.typ", "old/plain.typ").await.ok();
    let checked = check(&session, &["old/poster.typ", "old/plain.typ"]).await;
    assert_eq!(broken(&checked), ["old/poster.typ"]);
}

#[tokio::test]
async fn changes_to_a_package_are_checked() {
    let app = App::start().await;
    let manifest = |entry: &str| {
        format!("[package]\nname = \"seal\"\nversion = \"0.1.0\"\nentrypoint = \"{entry}\"\n")
    };
    let (toml, lib) = (
        "packages/seal/0.1.0/typst.toml",
        "packages/seal/0.1.0/lib.typ",
    );
    let files = [
        (toml, manifest("lib.typ")),
        (lib, "#let stamp() = h(1pt)\n".into()),
        ("packages/seal/0.1.0/other.typ", "#let other = 1\n".into()),
        (
            "letter.typ",
            "#import \"@local/seal:0.1.0\": stamp\n#stamp()\n".into(),
        ),
    ];
    let files: Vec<(&str, &str)> = files.iter().map(|(p, text)| (*p, text.as_str())).collect();
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write(lib, "#let stamp() = h(1)\n").await.ok();
    let checked = check(&session, &[lib]).await;
    assert_eq!(broken(&checked), ["letter.typ"]);
    // Named as the workspace's file, so that it can be opened.
    assert_eq!(checked["broken"][0]["error"]["path"], lib);

    session.write(toml, manifest("other.typ")).await.ok();
    assert_eq!(broken(&check(&session, &[toml]).await), ["letter.typ"]);
}

#[tokio::test]
async fn a_template_renamed_on_the_default_branch_is_checked() {
    let app = App::start().await;
    let style = "#let gold = orange\n#let a = 1\n#let b = 2\n#let c = 3\n#let d = 4\n";
    let poster = "#import \"style.typ\": gold\n#text(gold)[Owls]\n";
    let files = [("style.typ", style), ("poster.typ", poster)];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let edited = style.replace("gold", "amber");
    session.write("style.typ", edited).await.ok();
    let ids = session.ids(&["style.typ"]).await;

    let poster = poster.replace("style", "theme");
    remote.rename("style.typ", "theme.typ", style);
    remote.push("Follow the rename", &[("poster.typ", &poster)]);
    ada.get("/api/w/docs/main").await.ok();
    // The same file, whether the session has followed already or not.
    let checked = check_ids(&session, ids).await;
    assert_eq!(broken(&checked), ["poster.typ"]);
}

#[tokio::test]
async fn a_change_the_default_branch_made_too_is_no_conflict() {
    let app = App::start().await;
    let files = [
        ("style.typ", "#let gold = orange\n#let size = 1pt\n"),
        (
            "poster.typ",
            "#import \"style.typ\": gold\n#text(gold)[Owls]\n",
        ),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let both = "#let amber = orange\n#let size = 2pt\n";
    session.write("style.typ", both).await.ok();

    let shared = "#let gold = orange\n#let size = 2pt\n";
    remote.push("Same size", &[("style.typ", shared)]);
    ada.get("/api/w/docs/main").await.ok();
    let checked = check(&session, &["style.typ"]).await;
    assert_eq!(broken(&checked), ["poster.typ"]);
}

#[tokio::test]
async fn a_rename_the_default_branch_half_has_is_checked() {
    let app = App::start().await;
    let style = "#let gold = orange\n";
    let poster = "#import \"style.typ\": gold\n#text(gold)[Owls]\n";
    let files = [("style.typ", style), ("poster.typ", poster)];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("style.typ", "theme.typ").await.ok();

    remote.push("Copy", &[("theme.typ", style)]);
    ada.get("/api/w/docs/main").await.ok();
    let checked = check(&session, &["theme.typ"]).await;
    assert_eq!(broken(&checked), ["poster.typ"]);
}
