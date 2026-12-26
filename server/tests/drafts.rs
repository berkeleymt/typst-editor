//! Commit descriptions drafted by a language model.

mod support;

use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use support::{
    ADMINS, App, Body, Session,
    model::{Behaviour, Model},
};

const FILES: &[(&str, &str)] = &[
    ("check-in.typ", "= Check-in\n\nDoors open at 8:30.\n"),
    (
        "parking.typ",
        "= Parking\n\nPark in lot A, behind the gym.\n",
    ),
    ("snacks.typ", "= Snacks\n\nBagels and juice.\n"),
];

async fn app(model: &Model) -> App {
    let settings = [
        ("OPENROUTER_API_KEY", "test-key"),
        ("OPENROUTER_URL", model.url.as_str()),
    ];
    App::start_with(&settings).await
}

/// A draft that doesn't wait its turn, as when someone presses Commit.
async fn draft(session: &Session<'_>, paths: &[&str]) -> Value {
    save(session).await;
    draft_ahead(session, paths).await
}

async fn save(session: &Session<'_>) {
    let url = format!("{}/save", session.path);
    session.person.post(&url, json!({})).await.ok();
}

async fn draft_ahead(session: &Session<'_>, paths: &[&str]) -> Value {
    let url = format!("{}/draft", session.path);
    let body = json!({ "files": session.ids(paths).await });
    let answer = session.person.post(&url, body).await;
    answer.json()["text"].clone()
}

fn sent(request: &Value) -> &str {
    request["messages"][1]["content"].as_str().unwrap()
}

#[tokio::test]
async fn a_draft_is_made_from_the_chosen_files_only() {
    let model = Model::start().await;
    let app = app(&model).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    let mut live = session.live().await;
    live.open("check-in.typ").await;
    live.append("check-in.typ", "Bring a signed waiver.\n")
        .await;
    session
        .write("snacks.typ", "= Snacks\n\nSecret pizza.\n")
        .await
        .ok();
    let rename = json!({ "from": "parking.typ", "to": "venue/parking.typ" });
    session.post("rename", rename).await.ok();

    model.says("\"Ask for a signed waiver at check-in.\"\n");
    let text = draft(&session, &["check-in.typ", "venue/parking.typ"]).await;
    assert_eq!(text, "Ask for a signed waiver at check-in");

    let asked = model.asked();
    assert_eq!(asked.len(), 1);
    let changes = sent(&asked[0]);
    assert!(
        changes.contains(
            "diff --git a/check-in.typ b/check-in.typ\n--- a/check-in.typ\n+++ b/check-in.typ\n@@ "
        ),
        "{changes}"
    );
    assert!(changes.contains("+Bring a signed waiver."), "{changes}");
    assert!(
        changes.contains("rename from parking.typ\nrename to venue/parking.typ\n"),
        "{changes}"
    );
    assert!(!changes.contains("pizza"), "{changes}");
    assert_eq!(
        asked[0]["provider"],
        json!({
            "only": ["google-vertex", "amazon-bedrock"],
            "order": ["google-vertex", "amazon-bedrock"],
            "zdr": true,
            "data_collection": "deny"
        })
    );

    // Nothing was committed, and files that aren't there give nothing to describe.
    assert_eq!(remote.log().len(), 1);
    let url = format!("{}/draft", session.path);
    let unknown = json!({ "files": [uuid::Uuid::new_v4()] });
    let drafted = ada.post(&url, unknown).await.json();
    assert_eq!(drafted["text"], Value::Null);
    assert_eq!(draft(&session, &[]).await, Value::Null);
    assert!(model.asked().is_empty());
}

#[tokio::test]
async fn an_edited_renamed_file_is_one_rename() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("snacks.typ", "lunch.typ").await.ok();
    session
        .write("lunch.typ", "= Snacks\n\nSandwiches at noon.\n")
        .await
        .ok();

    model.says("Replace snacks with lunch");
    draft(&session, &["lunch.typ"]).await;
    let asked = model.asked();
    let changes = sent(&asked[0]);
    assert!(
        changes.contains("rename from snacks.typ\nrename to lunch.typ\n"),
        "{changes}"
    );
    assert!(changes.contains("-Bagels and juice."), "{changes}");
    assert!(changes.contains("+Sandwiches at noon."), "{changes}");
    assert!(!changes.contains("deleted file"), "{changes}");
}

#[tokio::test]
async fn a_folder_in_a_deleted_files_place_is_not_sent_with_it() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", &[("notes", "Old notes.\n"), ("main.typ", "Hi.\n")])
        .await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("notes").await.ok();
    session
        .write("notes/secret.typ", "Not chosen.\n")
        .await
        .ok();

    model.says("Delete the old notes");
    draft(&session, &["notes"]).await;
    let asked = model.asked();
    let changes = sent(&asked[0]);
    assert!(
        changes.contains("diff --git a/notes b/notes\ndeleted file mode"),
        "{changes}"
    );
    assert!(!changes.contains("Not chosen"), "{changes}");
}

#[tokio::test]
async fn a_conflict_settled_with_mains_version_can_be_described() {
    let model = Model::start().await;
    let app = app(&model).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("snacks.typ", "Fruit.\n").await.ok();
    remote.push("Rewrite", &[("snacks.typ", "Cake.\n")]);
    session.conflict("snacks.typ").await;
    session.resolve("snacks.typ", "theirs").await.ok();

    model.says("Keep main's snacks");
    assert_eq!(draft(&session, &["snacks.typ"]).await, "Keep main's snacks");
    let asked = model.asked();
    assert!(sent(&asked[0]).contains("Settled a conflict in snacks.typ"));
}

#[tokio::test]
async fn a_conflict_settled_with_your_version_is_not_called_mains_after_a_rename() {
    let model = Model::start().await;
    let app = app(&model).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session
        .write("snacks.typ", "= Snacks\n\nFruit.\n")
        .await
        .ok();
    remote.push("Rewrite", &[("snacks.typ", "= Snacks\n\nCake.\n")]);
    session.conflict("snacks.typ").await;
    session.resolve("snacks.typ", "mine").await.ok();
    session.rename("snacks.typ", "lunch.typ").await.ok();

    model.says("Offer fruit for lunch");
    draft(&session, &["lunch.typ"]).await;
    let asked = model.asked();
    let changes = sent(&asked[0]);
    assert!(
        changes.contains("rename from snacks.typ\nrename to lunch.typ\n"),
        "{changes}"
    );
    assert!(changes.contains("+Fruit."), "{changes}");
    assert!(!changes.contains("Settled"), "{changes}");
}

#[tokio::test]
async fn a_huge_change_is_cut_short_without_hiding_the_other_files() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session
        .write("check-in.typ", "é".repeat(500_000))
        .await
        .ok();
    session
        .write("logo.png", b"\x89PNG\0\0\xff\xfe".to_vec())
        .await
        .ok();
    session
        .write("snacks.typ", "= Snacks\n\nFruit.\n")
        .await
        .ok();

    model.says("Add the logo");
    draft(&session, &["check-in.typ", "logo.png", "snacks.typ"]).await;
    let asked = model.asked();
    let changes = sent(&asked[0]);
    assert!(changes.len() < 30_000, "{}", changes.len());
    assert!(changes.contains("Binary files /dev/null and b/logo.png differ"));
    assert!(changes.contains("+Fruit."));
}

#[tokio::test]
async fn the_model_is_asked_once_about_the_same_changes() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("snacks.typ", "Fruit.\n").await.ok();

    model.says("Offer fruit");
    let paths = ["snacks.typ"];
    let (one, two) = tokio::join!(draft(&session, &paths), draft(&session, &paths));
    assert_eq!((one, two), ("Offer fruit".into(), "Offer fruit".into()));
    assert_eq!(draft(&session, &paths).await, "Offer fruit");
    assert_eq!(model.asked().len(), 1);

    session.write("snacks.typ", "Cake.\n").await.ok();
    model.says("Offer cake");
    assert_eq!(draft(&session, &paths).await, "Offer cake");
}

#[tokio::test]
async fn without_a_usable_answer_there_is_no_draft_and_committing_still_works() {
    let model = Model::start().await;
    let app = app(&model).await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("snacks.typ", "Fruit.\n").await.ok();

    model.will(Behaviour::Fails);
    assert_eq!(draft(&session, &["snacks.typ"]).await, Value::Null);
    model.says(&"I can't describe this. ".repeat(20));
    assert_eq!(draft(&session, &["snacks.typ"]).await, Value::Null);

    model.says("Fix a typo\n\nWait, the change added the typo.\n\nMisspell fruit");
    assert_eq!(draft(&session, &["snacks.typ"]).await, Value::Null);

    // A commit goes through while the model hangs, and the draft gives up soon.
    model.will(Behaviour::Hangs);
    let started = Instant::now();
    let committing = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        session.commit("Fruit").await.ok();
        started.elapsed()
    };
    let (text, committed) = tokio::join!(draft(&session, &["snacks.typ"]), committing);
    assert_eq!(text, Value::Null);
    assert!(committed < Duration::from_secs(3), "{committed:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(remote.read("snacks.typ").unwrap(), "Fruit.\n");
}

#[tokio::test]
async fn an_admin_can_turn_drafts_off_and_nothing_is_sent() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    app.idp.person("grace", &[ADMINS]);
    let (ada, grace) = (app.staff("ada").await, app.sign_in("grace").await);
    let session = ada.start_session("docs").await;
    session.write("snacks.typ", "Fruit.\n").await.ok();
    model.says("Offer fruit");
    let set = |on: bool| Some(Body::Json(json!({ "draft_descriptions": on })));

    ada.send(Method::PATCH, "/api/w/docs", set(false))
        .await
        .expect(StatusCode::FORBIDDEN);
    assert_eq!(draft(&session, &["snacks.typ"]).await, "Offer fruit");
    model.asked();

    grace
        .send(Method::PATCH, "/api/w/docs", set(false))
        .await
        .ok();
    assert_eq!(
        ada.get("/api/w/docs").await.json()["draft_descriptions"],
        false
    );
    assert_eq!(draft(&session, &["snacks.typ"]).await, Value::Null);
    assert!(model.asked().is_empty());

    grace
        .send(Method::PATCH, "/api/w/docs", set(true))
        .await
        .ok();
    assert_eq!(draft(&session, &["snacks.typ"]).await, "Offer fruit");
}

#[tokio::test]
async fn without_a_key_there_are_no_drafts() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("snacks.typ", "Fruit.\n").await.ok();
    assert_eq!(draft(&session, &["snacks.typ"]).await, Value::Null);
}

#[tokio::test]
async fn files_that_keep_changing_are_described_every_ten_seconds() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let paths = ["snacks.typ"];

    session.write("snacks.typ", "Fruit.\n").await.ok();
    model.says("Offer fruit");
    let start = Instant::now();
    assert_eq!(draft_ahead(&session, &paths).await, "Offer fruit");

    // A later draft waits its turn, then describes the newest text.
    session.write("snacks.typ", "Cake.\n").await.ok();
    model.says("Offer pie");
    let (text, ()) = tokio::join!(draft_ahead(&session, &paths), async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        session.write("snacks.typ", "Pie.\n").await.ok();
    });
    assert_eq!(text, "Offer pie");
    assert!(start.elapsed() >= Duration::from_secs(9));
    let asked = model.asked();
    assert_eq!(asked.len(), 2);
    assert!(sent(&asked[1]).contains("+Pie."), "{}", sent(&asked[1]));

    // Saving on purpose doesn't leave it waiting.
    session.write("snacks.typ", "Soup.\n").await.ok();
    model.says("Offer soup");
    let start = Instant::now();
    let (text, ()) = tokio::join!(draft_ahead(&session, &paths), async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        save(&session).await;
    });
    assert_eq!(text, "Offer soup");
    assert!(start.elapsed() < Duration::from_secs(5));
}

/// Committing a file at the old name of a renamed one takes that one along.
#[tokio::test]
async fn a_draft_is_also_about_the_rename_that_a_chosen_file_needs() {
    let model = Model::start().await;
    let app = app(&model).await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("parking.typ", "venue.typ").await.ok();
    session.write("parking.typ", "Take the bus.\n").await.ok();

    model.says("Move the venue");
    draft(&session, &["parking.typ"]).await;
    let asked = model.asked();
    let changes = sent(&asked[0]);
    assert!(changes.contains("rename to venue.typ\n"), "{changes}");
    assert!(changes.contains("+Take the bus."), "{changes}");
}
