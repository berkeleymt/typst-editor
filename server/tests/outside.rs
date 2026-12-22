//! What happens to the repository outside the editor.

mod support;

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

/// Commits dropped from the default branch are dropped from the session too,
/// without touching what the session changed itself.
#[tokio::test]
async fn a_force_push_back_to_an_older_commit_is_followed() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let session = ada.start_session("docs").await;
    let original = remote.head();
    let mistake = &[("new.typ", "New.\n"), ("other.typ", "Mistake.\n")];

    // Once with nothing changed in the session, once with a change of its own.
    for mine in [None, Some("= Mine\n")] {
        remote.push("Mistake", mistake);
        session.saved("new.typ", "New.\n").await;
        if let Some(text) = mine {
            session.write("main.typ", text).await.ok();
        }
        remote.force(original);
        session.saved("other.typ", "Other.\n").await;
        assert_eq!(session.files().await, ["main.typ", "other.typ"]);
    }

    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
    session.write("other.typ", "Mine too.\n").await.ok();
    assert_eq!(session.view().await["conflicts"], serde_json::json!([]));
    session.commit("Mine").await.ok();
    assert_eq!(remote.parents(remote.head()), [original]);
    assert_eq!(remote.read("new.typ"), None);
    assert_eq!(remote.read("other.typ").unwrap(), "Mine too.\n");
}
