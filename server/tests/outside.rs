//! What happens to the repository outside the editor.

mod support;

use reqwest::StatusCode;
use support::{App, STAFF};

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n"), ("other.typ", "Other.\n")];

/// Git can't hold `feature` and `feature/x` at once, so a copy of the old
/// branch must not get in the way of syncing.
#[tokio::test]
async fn replacing_a_branch_or_tag_with_one_inside_it_does_not_stop_syncing() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    remote.create_ref("refs/heads/feature");
    remote.create_ref("refs/tags/v1");
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    session.commit("Mine").await.ok();

    remote.delete_ref("refs/heads/feature");
    remote.delete_ref("refs/tags/v1");
    remote.create_ref("refs/heads/feature/x");
    remote.create_ref("refs/tags/v1/x");
    remote.push("Outside", &[("new.typ", "New.\n")]);

    session.saved("new.typ", "New.\n").await;
    session.write("main.typ", "= Mine again\n").await.ok();
    session.commit("Mine again").await.ok();
    assert_eq!(remote.read("main.typ").unwrap(), "= Mine again\n");
}

#[tokio::test]
async fn a_file_can_be_read_as_it_was_before_the_session_changed_it() {
    let app = App::start().await;
    let remote = app
        .workspace("docs", &[("a.typ", "A\n"), ("b.typ", "B\n")])
        .await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let base = async |file: &str| ada.get(&format!("{}/base/{file}", session.path)).await;

    session.write("a.typ", "Ada's A\n").await.ok();
    session.write("new.typ", "New\n").await.ok();
    assert_eq!(base("a.typ").await.text(), "A\n");
    base("new.typ").await.expect(StatusCode::NOT_FOUND);

    // Outside changes to a file the session changed wait for its commit; others are taken.
    remote.push(
        "Outside",
        &[("a.typ", "Main's A\n"), ("b.typ", "Main's B\n")],
    );
    let followed = support::eventually(async || base("b.typ").await.text() == "Main's B\n").await;
    assert!(followed, "the session never took the push");
    assert_eq!(base("a.typ").await.text(), "A\n");
}
