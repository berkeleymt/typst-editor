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
    let url = format!("{}/check", session.path);
    let answer = session.person.post(&url, json!({ "paths": paths })).await;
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
