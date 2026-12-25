//! Looking at old versions and putting one back.

mod support;

use reqwest::StatusCode;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use support::App;

const FILES: &[(&str, &str)] = &[("main.typ", "= Title\n\nFirst line.\n")];

/// Grace is typing when Ada restores an older version of the file. Ada is
/// warned first; when she goes ahead, Grace is told, and what Grace wrote is
/// kept and can be put back.
#[tokio::test]
async fn restoring_an_old_version_keeps_what_it_replaces() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let original = remote.head().to_string();

    let mut a = session.live().await;
    a.open("main.typ").await;
    let mut g = graces.live().await;
    g.open("main.typ").await;
    g.append("main.typ", "Grace's earlier text.\n").await;
    a.shows(
        "main.typ",
        "= Title\n\nFirst line.\nGrace's earlier text.\n",
    )
    .await;

    // Ada opens the old version; the page notes what the files are.
    let opened = session.open_commit().await;
    // Grace keeps typing while Ada looks at it.
    g.append("main.typ", "Grace's newest text.\n").await;
    let full = "= Title\n\nFirst line.\nGrace's earlier text.\nGrace's newest text.\n";
    a.shows("main.typ", full).await;

    let body = json!({ "path": "main.typ", "commit": original, "seen": opened });
    let warned = session
        .post("restore", body.clone())
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(warned["changed"][0]["edited_by"], json!(["Grace"]));
    assert_eq!(
        a.text("main.typ"),
        full,
        "a refused restore changed the file"
    );

    // Warned, she restores anyway.
    let forced = json!({ "path": "main.typ", "commit": original });
    let saved = session.post("restore", forced).await.json()["saved"].clone();
    assert!(saved.is_string());
    a.shows("main.typ", "= Title\n\nFirst line.\n").await;
    g.shows("main.typ", "= Title\n\nFirst line.\n").await;
    assert!(
        g.until(|g| !g.notices.is_empty()).await,
        "Grace was never told"
    );
    assert_eq!(g.notices[0]["type"], "restored");
    assert_eq!(g.notices[0]["path"], "main.typ");
    assert_eq!(g.notices[0]["by"]["name"], "Ada");
    assert_eq!(g.notices[0]["saved"], saved);

    // What it replaced is listed, with all of Grace's text, for anyone in the session.
    let list = grace.log("docs", "saved", "path=main.typ").await;
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], saved);
    assert_eq!(list[0]["author"]["name"], "Ada");
    assert_eq!(grace.saved("docs", &saved).await, full);

    // Grace puts her text back; that in turn keeps what it replaces.
    let back = graces
        .post("restore", json!({ "path": "main.typ", "commit": saved }))
        .await
        .json();
    assert!(back["saved"].is_string());
    a.shows("main.typ", full).await;
    session.saved("main.typ", full).await;
    assert_eq!(ada.log("docs", "saved", "").await.len(), 2);
}

#[tokio::test]
async fn restoring_goes_ahead_unwarned_when_nobody_has_edited_since() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("viewer", &[]);
    app.set_role("docs", "user", "viewer", "view").await;
    let ada = app.staff("ada").await;
    let viewer = app.sign_in("viewer").await;
    let session = ada.start_session("docs").await;
    let original = remote.head().to_string();
    let restore = format!("{}/restore", session.path);

    // Ada's own edits count too, if they are from after she opened the version.
    let mut a = session.live().await;
    a.open("main.typ").await;
    a.append("main.typ", "Ada's draft.\n").await;
    let opened = session.open_commit().await;
    a.append("main.typ", "More of it.\n").await;
    session
        .saved(
            "main.typ",
            "= Title\n\nFirst line.\nAda's draft.\nMore of it.\n",
        )
        .await;

    let body = json!({ "path": "main.typ", "commit": original, "seen": opened });
    let warned = ada.post(&restore, body).await.refused(StatusCode::CONFLICT);
    assert_eq!(warned["changed"][0]["edited_by"], json!(["Ada"]));
    // A commit that isn't there counts as another version.
    let nowhere = "0123456789012345678901234567890123456789";
    let body = json!({ "path": "main.typ", "commit": original, "seen": nowhere });
    ada.post(&restore, body).await.refused(StatusCode::CONFLICT);

    let opened = session.open_commit().await;
    let body = json!({ "path": "main.typ", "commit": original, "seen": opened });
    let saved = ada.post(&restore, body.clone()).await.json()["saved"].clone();
    assert!(saved.is_string());
    a.shows("main.typ", "= Title\n\nFirst line.\n").await;
    // Restoring what is already there changes and saves nothing.
    assert_eq!(ada.post(&restore, body).await.json()["saved"], Value::Null);

    // Not a version of this repository, and not for someone who can only view.
    let unknown = json!({ "path": "main.typ", "commit": nowhere });
    ada.post(&restore, unknown)
        .await
        .expect(StatusCode::NOT_FOUND);
    let theirs = json!({ "path": "main.typ", "commit": original });
    viewer
        .post(&restore, theirs)
        .await
        .expect(StatusCode::FORBIDDEN);
    assert_eq!(viewer.log("docs", "saved", "").await.len(), 1);
}

/// A commit is undone in a file, whole or one change at a time, and what was
/// edited since stays.
#[tokio::test]
async fn undoing_a_change_keeps_later_edits() {
    let app = App::start().await;
    let text = |a: &str, c: &str, e: &str| format!("{a}b1\nb2\n{c}d1\nd2\n{e}");
    let old = text("a\n", "c\n", "e");
    let remote = app.workspace("docs", &[("main.typ", &old)]).await;
    let ada = app.staff("ada").await;
    let edit = text("A\n", "", "e");
    let commit = remote.push("Edit", &[("main.typ", &edit)]).to_string();
    let session = ada.start_session("docs").await;
    let undo = async |change: Value| {
        let body = json!({ "path": "main.typ", "commit": commit, "undo": true, "change": change });
        session.post("restore", body).await
    };
    let write = async |text: String| {
        session.write("main.typ", text).await.ok();
    };

    // Only the deleted section comes back, below a line edited since.
    write(text("A\n", "", "E")).await;
    let section = json!({ "from": 3, "to": 3, "old_from": 3, "old_to": 4 });
    let done = undo(section.clone()).await.json();
    assert_eq!(done["changed"], true);
    session.saved("main.typ", &text("A\n", "c\n", "E")).await;
    assert_eq!(undo(section).await.json()["changed"], false);

    // Then all that is left of the commit.
    undo(Value::Null).await.ok();
    session.saved("main.typ", &text("a\n", "c\n", "E")).await;

    let nowhere = json!({ "from": 90, "to": 91, "old_from": 0, "old_to": 0 });
    undo(nowhere).await.expect(StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn undoing_an_added_or_deleted_file() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    remote.push("Add", &[("new.typ", "New.\n")]);
    let added = remote.head().to_string();
    let session = ada.start_session("docs").await;
    let undo = json!({ "path": "new.typ", "commit": added, "undo": true });

    let done = session.post("restore", undo.clone()).await.json();
    assert!(done["saved"].is_string());
    session.read("new.typ").await.expect(StatusCode::NOT_FOUND);
    assert_eq!(session.post("restore", undo).await.json()["changed"], false);
}

/// A change is undone in the file it was made to, not in one that got its name.
#[tokio::test]
async fn undoing_never_touches_another_file() {
    let app = App::start().await;
    let body = "One.\nTwo.\nThree.\n";
    let old = format!("Guide\n{body}");
    let files = [("draft.typ", &*old), ("notes", "Notes.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let edited = format!("Handbook\n{body}");
    let retitle = remote.push("Retitle", &[("draft.typ", &edited)]);
    let deleted = remote.delete("Delete notes", "notes");
    let session = ada.start_session("docs").await;
    let undo = async |path: &str, commit: git2::Oid| {
        let body = json!({ "path": path, "commit": commit.to_string(), "undo": true });
        session.post("restore", body).await
    };

    session.rename("draft.typ", "handbook.typ").await.ok();
    session
        .write("draft.typ", "Handbook\nAnother.\n")
        .await
        .ok();
    assert_eq!(
        undo("draft.typ", retitle).await.json()["path"],
        "handbook.typ"
    );
    session.saved("handbook.typ", &old).await;
    session.saved("draft.typ", "Handbook\nAnother.\n").await;

    // A folder has the deleted file's name now.
    session.write("notes/new.typ", "New.\n").await.ok();
    undo("notes", deleted).await.refused(StatusCode::CONFLICT);
    session.saved("notes/new.typ", "New.\n").await;
}

/// A copy is closer to what the file was than the file itself, once that is
/// edited, but it isn't where the file went.
#[tokio::test]
async fn undoing_goes_to_the_edited_file_and_not_its_copy() {
    let app = App::start().await;
    let old = "One.\nTwo.\nThree.\n";
    let remote = app.workspace("docs", &[("draft.typ", old)]).await;
    let ada = app.staff("ada").await;
    let edited = "One.\nTwo.\nThree, edited.\n";
    let commit = remote.push("Edit", &[("draft.typ", edited)]).to_string();
    let session = ada.start_session("docs").await;
    session.write("copy.typ", edited).await.ok();
    let more = format!("Before.\n\n{edited}");
    session.write("draft.typ", more).await.ok();

    let body = json!({ "path": "draft.typ", "commit": commit, "undo": true });
    let undone = session.post("restore", body).await.json();
    assert_eq!(undone["path"], "draft.typ");
    session
        .saved("draft.typ", &format!("Before.\n\n{old}"))
        .await;
    session.saved("copy.typ", edited).await;
}

/// Even when a file much like it has its old name now.
#[tokio::test]
async fn undoing_goes_to_the_renamed_file_and_not_the_one_in_its_place() {
    let app = App::start().await;
    let old = "Title\nBody\nOld\nEnd\n";
    let edited = "Title\nBody\nNew\nEnd\n";
    let next = format!("{edited}Appendix\n");
    let files = [("draft.typ", old), ("next.typ", next.as_str())];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let commit = remote.push("Edit", &[("draft.typ", edited)]).to_string();
    let session = ada.start_session("docs").await;
    session.rename("draft.typ", "archive.typ").await.ok();
    session.rename("next.typ", "draft.typ").await.ok();

    let body = json!({ "path": "draft.typ", "commit": commit, "undo": true });
    let undone = session.post("restore", body).await.json();
    assert_eq!(undone["path"], "archive.typ");
    session.saved("archive.typ", old).await;
    session.saved("draft.typ", &next).await;
}

/// Discarding a rename brings the file back where a folder is now: what was in
/// that is kept as saved versions.
#[tokio::test]
async fn discarding_a_move_saves_what_is_in_a_folder_in_its_way() {
    let app = App::start().await;
    app.workspace("docs", &[("notes", "Notes.\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("notes", "archive.typ").await.ok();
    session.write("notes/draft.typ", "Draft.\n").await.ok();

    let body = json!({ "path": "archive.typ" });
    session.post("discard", body).await.ok();
    assert_eq!(session.files().await, ["notes"]);
    // All that one action replaced is in one commit.
    let kept = ada.log("docs", "saved", "").await;
    assert_eq!(kept.len(), 1);
    let id = kept[0]["id"].as_str().unwrap();
    for (path, text) in [("notes/draft.typ", "Draft.\n"), ("archive.typ", "Notes.\n")] {
        assert_eq!(ada.saved_file("docs", id, path).await, text);
    }
}

/// A discard names the version it was decided on, like a restore.
#[tokio::test]
async fn a_discard_of_what_nobody_saw_is_refused() {
    let app = App::start().await;
    app.workspace("docs", &[("main.typ", "Old.\n")]).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "Ada's.\n").await.ok();
    let seen = session.open_commit().await;
    let graces = grace.session("docs", &session.id);
    graces.write("main.typ", "Grace's.\n").await.ok();

    let discard = json!({ "path": "main.typ", "seen": seen });
    let refused = session.post("discard", discard).await;
    let refused = refused.refused(StatusCode::CONFLICT);
    assert_eq!(refused["changed"][0]["path"], "main.typ");
    assert_eq!(refused["changed"][0]["edited_by"], json!(["Ada", "Grace"]));
    assert_eq!(session.read("main.typ").await.text(), "Grace's.\n");
    assert!(ada.log("docs", "saved", "").await.is_empty());

    let discard = json!({ "path": "main.typ", "seen": session.open_commit().await });
    session.post("discard", discard).await.ok();
    assert_eq!(session.read("main.typ").await.text(), "Old.\n");
}

/// Someone who has a renamed file open follows it back when that is discarded.
#[tokio::test]
async fn a_document_goes_back_with_a_discarded_rename() {
    let app = App::start().await;
    app.workspace("docs", &[("a.typ", "One.\nTwo.\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut live = session.live().await;
    live.open("a.typ").await;
    let document = live.id("a.typ");
    session.rename("a.typ", "b.typ").await.ok();
    live.open("b.typ").await;
    assert_eq!(live.id("b.typ"), document);
    live.append("b.typ", "More.\n").await;
    session.saved("b.typ", "One.\nTwo.\nMore.\n").await;

    let discard = json!({ "path": "b.typ" });
    session.post("discard", discard).await.ok();
    let told = live
        .until(|live| live.moved_to("b.typ") == Some("a.typ"))
        .await;
    assert!(told);
    let mut live = session.live().await;
    assert_eq!(live.open("a.typ").await, "One.\nTwo.\n");
    assert_eq!(live.id("a.typ"), document);
}

fn summaries(entries: &Value) -> Vec<String> {
    let commits = entries.as_array().unwrap().iter();
    commits
        .filter(|e| e["kind"] == "commit")
        .map(|e| e["summary"].as_str().unwrap().to_owned())
        .collect()
}

/// The history of the whole workspace: main's commits and saved versions in
/// one list, in pages, narrowed to a file, a folder or a person.
#[tokio::test]
async fn the_workspace_has_one_history() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let reader = app.sign_in("reader").await;
    let ada_id = ada.get("/api/me").await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let grace_id = grace.get("/api/me").await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let log = async |query: &str| reader.get(&format!("/api/w/docs/log{query}")).await.json();

    let files = [
        ("chapters/one.typ", "One.\n"),
        ("notes.typ", "Some notes to keep.\nMore notes.\n"),
    ];
    let added = remote.push_as("Outsider", "Add chapters", &files);
    let session = ada.start_session("docs").await;
    session.rename("notes.typ", "journal.typ").await.ok();
    session.commit("Rename notes").await.ok();
    session.write("journal.typ", "A journal now.\n").await.ok();
    session.commit("Edit journal").await.ok();
    let edited = remote.head();
    // Grace drafts in a chapter and drops it: the draft is kept as a saved version.
    let graces = grace.session("docs", &session.id);
    graces
        .write("chapters/one.typ", "Grace's draft.\n")
        .await
        .ok();
    let dropped = graces
        .post("discard", json!({ "path": "chapters/one.typ" }))
        .await
        .json();
    session.write("main.typ", "= New title\n").await.ok();
    session
        .commit("Title\n\nThe printers wanted one")
        .await
        .ok();

    // Everything, newest first.
    let all = log("").await;
    let entries = &all["entries"];
    assert_eq!(all["next"], Value::Null);
    assert_eq!(
        summaries(entries),
        [
            "Title",
            "Edit journal",
            "Rename notes",
            "Add chapters",
            "Initial files"
        ]
    );
    let title = &entries[0];
    assert_eq!(title["id"], remote.head().to_string());
    assert_eq!(title["parent"], edited.to_string());
    assert_eq!(title["author"], json!({ "id": ada_id, "name": "Ada" }));
    assert_eq!(
        title["files"],
        json!([{ "path": "main.typ", "kind": "modified" }])
    );
    assert_eq!(title["resolved"], Value::Null);
    let find = |summary: &str| {
        let found = entries
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["summary"] == summary);
        found.unwrap().clone()
    };
    assert_eq!(
        find("Rename notes")["files"],
        json!([{ "path": "journal.typ", "kind": "renamed", "from": "notes.typ" }])
    );
    assert_eq!(
        find("Add chapters")["author"],
        json!({ "id": null, "name": "Outsider" })
    );
    assert_eq!(find("Initial files")["parent"], Value::Null);
    assert_eq!(
        title["lines"],
        json!({ "main.typ": { "added": 1, "removed": 3 } })
    );
    assert_eq!(
        find("Initial files")["lines"]["main.typ"],
        json!({ "added": 3, "removed": 0 })
    );
    let one = ada.get(&format!("/api/w/docs/log/{}", remote.head())).await;
    assert_eq!(one.json()["lines"], title["lines"]);
    let saved: Vec<&Value> = entries
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "saved")
        .collect();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0]["id"], dropped["saved"]);
    assert_eq!(
        saved[0]["author"],
        json!({ "id": grace_id, "name": "Grace" })
    );
    assert_eq!(saved[0]["files"][0]["path"], "chapters/one.typ");
    assert_eq!(saved[0]["session"], session.id);

    // In pages.
    let mut paged = Vec::new();
    let mut offset = json!(0);
    while !offset.is_null() {
        let page = log(&format!("?limit=4&offset={offset}")).await;
        assert!(page["entries"].as_array().unwrap().len() <= 4);
        paged.extend(page["entries"].as_array().unwrap().clone());
        offset = page["next"].clone();
    }
    assert_eq!(&Value::Array(paged), entries);
    assert_eq!(log("?limit=4").await["next"], 4);

    // One file, followed back through its rename.
    let journal = log("?path=journal.typ").await;
    assert_eq!(
        summaries(&journal["entries"]),
        ["Edit journal", "Rename notes", "Add chapters"]
    );
    assert_eq!(journal["entries"].as_array().unwrap().len(), 3);
    assert_eq!(journal["names"], json!(["journal.typ", "notes.typ"]));
    assert_eq!(all["names"], json!([]));
    let called = |log: &Value| -> Vec<Value> {
        let entries = log["entries"].as_array().unwrap();
        entries.iter().map(|e| e["paths"][0].clone()).collect()
    };
    assert_eq!(
        called(&journal),
        ["journal.typ", "journal.typ", "notes.typ"]
    );
    // Under a name it no longer has, up to the rename that ended it.
    assert_eq!(
        summaries(&log("?path=notes.typ").await["entries"]),
        ["Rename notes", "Add chapters"]
    );
    // By words, in what an entry says, who made it, its files or its id.
    assert_eq!(
        summaries(&log("?q=NOTES%20ada").await["entries"]),
        ["Rename notes"]
    );
    let by_id = format!("?q={}", &title["id"].as_str().unwrap()[..8]);
    assert_eq!(summaries(&log(&by_id).await["entries"]), ["Title"]);
    assert_eq!(summaries(&log("?q=printers").await["entries"]), ["Title"]);
    assert_eq!(log("?q=nowhere").await["entries"], json!([]));
    // One folder, saved versions included.
    let chapters = log("?folder=chapters").await;
    assert_eq!(summaries(&chapters["entries"]), ["Add chapters"]);
    assert_eq!(chapters["entries"].as_array().unwrap().len(), 2);
    // One person: by id for people here, by name for those who commit from outside.
    let adas = log(&format!("?person={ada_id}")).await;
    assert_eq!(
        summaries(&adas["entries"]),
        ["Title", "Edit journal", "Rename notes"]
    );
    assert_eq!(adas["entries"].as_array().unwrap().len(), 3);
    let graces_log = log(&format!("?person={grace_id}")).await;
    assert_eq!(graces_log["entries"].as_array().unwrap().len(), 1);
    assert_eq!(graces_log["entries"][0]["kind"], "saved");
    assert_eq!(
        summaries(&log("?author=Outsider").await["entries"]),
        ["Add chapters"]
    );
    assert_eq!(
        summaries(&log("?path=journal.typ&author=Outsider").await["entries"]),
        ["Add chapters"]
    );
    // Any of several files, folders or people, and both of a place and a person.
    let several = log("?path=notes.typ&path=main.typ&folder=chapters&author=Outsider").await;
    assert_eq!(summaries(&several["entries"]), ["Add chapters"]);
    let both = format!("?person={ada_id}&author=Outsider");
    assert_eq!(
        summaries(&log(&both).await["entries"]),
        ["Title", "Edit journal", "Rename notes", "Add chapters"]
    );
    let places = log("?path=main.typ&path=journal.typ").await;
    let places = summaries(&places["entries"]);
    assert!(
        ["Title", "Rename notes"]
            .iter()
            .all(|summary| places.iter().any(|place| place == summary))
    );
    // The rename is Ada's, but the file's earlier name still comes along.
    assert_eq!(
        log("?path=journal.typ&author=Outsider").await["names"],
        json!(["journal.typ", "notes.typ"])
    );

    // Which files the list can be filtered by: names no longer in use, too.
    let paths = reader.get("/api/w/docs/log/paths").await.json();
    let paths = paths.as_array().unwrap();
    for path in ["main.typ", "chapters/one.typ", "journal.typ", "notes.typ"] {
        assert!(paths.contains(&json!(path)), "{path} in {paths:?}");
    }

    // Who the list can be filtered by: Grace only has a saved version.
    assert_eq!(
        reader.get("/api/w/docs/log/people").await.json(),
        json!([
            { "id": ada_id, "name": "Ada" },
            { "id": grace_id, "name": "Grace" },
            { "id": null, "name": "Outsider" },
            { "id": null, "name": "Someone Else" },
        ])
    );

    // What one commit changed, file by file.
    let one = reader.get(&format!("/api/w/docs/log/{added}")).await.json();
    assert_eq!(one["summary"], "Add chapters");
    assert_eq!(
        one["files"],
        json!([
            { "path": "chapters/one.typ", "kind": "added" },
            { "path": "notes.typ", "kind": "added" },
        ])
    );
    let unknown = "/api/w/docs/log/0123456789012345678901234567890123456789";
    reader.get(unknown).await.expect(StatusCode::NOT_FOUND);
    // A saved version, the same way.
    let entry = format!("/api/w/docs/log/{}", dropped["saved"].as_str().unwrap());
    assert_eq!(&reader.get(&entry).await.json(), saved[0]);

    // Saved text can be read by someone who can only view.
    let saved_text = reader.saved("docs", &dropped["saved"]).await;
    assert_eq!(saved_text, "Grace's draft.\n");
    assert_eq!(
        log("?folder=chapters").await["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // And it can be put back.
    let later = grace.start_session("docs").await;
    later
        .post(
            "restore",
            json!({ "path": "chapters/one.typ", "commit": dropped["saved"] }),
        )
        .await
        .ok();
    assert_eq!(
        later.read("chapters/one.typ").await.text(),
        "Grace's draft.\n"
    );

    app.anonymous()
        .get("/api/w/docs/log")
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

/// Any commit can be browsed read only, like main.
#[tokio::test]
async fn the_workspace_can_be_browsed_at_any_commit() {
    let app = App::start().await;
    let files = [
        ("main.typ", "= Then\n\nAs it was.\n"),
        ("old.typ", "Only back then.\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    let reader = app.sign_in("reader").await;
    let then = remote.head();
    remote.push("Move on", &[("main.typ", "= Now\n"), ("new.typ", "New.\n")]);
    let at = format!("/api/w/docs/history/{then}");

    let view = reader.get(&format!("{at}/files")).await.json();
    assert_eq!(view["commit"], then.to_string());
    assert_eq!(support::names(&view["files"]), ["main.typ", "old.typ"]);
    assert_eq!(
        reader.get(&format!("{at}/files/main.typ")).await.text(),
        "= Then\n\nAs it was.\n"
    );
    let hits = reader.get(&format!("{at}/search?q=as it was")).await.json();
    assert_eq!(hits[0]["path"], "main.typ");
    assert_eq!(hits[0]["line"], 3);
    // What was only added later isn't there.
    assert_eq!(
        reader.get(&format!("{at}/search?q=new.")).await.json(),
        json!([])
    );
    let pdf = reader.get(&format!("{at}/pdf?main=main.typ")).await.ok();
    assert!(pdf.body.starts_with(b"%PDF"));
    let place = json!({ "main": "main.typ", "path": "main.typ", "line": 3, "column": 1 });
    let page = reader.post(&format!("{at}/jump/page"), place).await.json();
    assert_eq!(page["page"], 1);

    // The start of its id is enough, and the whole one comes back.
    let short = &then.to_string()[..7];
    let files = format!("/api/w/docs/history/{short}/files");
    assert_eq!(reader.get(&files).await.json(), view);
    for length in [7, 32] {
        let start = &then.to_string()[..length];
        let entry = reader.get(&format!("/api/w/docs/log/{start}")).await.json();
        assert_eq!(entry["id"], then.to_string());
    }
    for not_an_id in ["HEAD", "main", "0"] {
        let files = format!("/api/w/docs/history/{not_an_id}/files");
        reader.get(&files).await.expect(StatusCode::NOT_FOUND);
    }

    // Only commits of the branch's history.
    let unknown = "/api/w/docs/history/0123456789012345678901234567890123456789";
    for rest in ["/files", "/search?q=a", "/pdf?main=main.typ"] {
        reader
            .get(&format!("{unknown}{rest}"))
            .await
            .expect(StatusCode::NOT_FOUND);
    }
}

/// The whole workspace goes back to an earlier commit, as uncommitted edits:
/// deleted files return, added ones go, and nothing typed since is lost.
#[tokio::test]
async fn the_whole_workspace_can_be_restored_to_a_commit() {
    let app = App::start().await;
    let files = [
        ("main.typ", "= Title\n"),
        ("other.typ", "Other.\n"),
        ("same.typ", "Same.\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let then = remote.head().to_string();
    let restore = format!("{}/restore-all", session.path);

    // Committed since: an edit, a new file and a deleted one.
    session.write("main.typ", "= Changed title\n").await.ok();
    session.write("new.typ", "New.\n").await.ok();
    session.remove("other.typ").await.ok();
    session.commit("Changes").await.ok();
    // Not committed: Ada adds a file, and Grace is typing in main.typ.
    session.write("extra.typ", "Extra.\n").await.ok();
    let opened = session.open_commit().await;
    let mut g = grace.session("docs", &session.id).live().await;
    g.open("main.typ").await;
    g.append("main.typ", "Grace is typing.\n").await;
    let graces = "= Changed title\nGrace is typing.\n";
    session.saved("main.typ", graces).await;

    // Ada is warned about the files others edited since she opened that version.
    let body = json!({ "commit": then, "seen": opened });
    let warned = ada
        .post(&restore, body.clone())
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(warned["changed"].as_array().unwrap().len(), 1);
    assert_eq!(warned["changed"][0]["path"], "main.typ");
    assert_eq!(warned["changed"][0]["edited_by"], json!(["Grace"]));
    assert_eq!(
        session.files().await,
        ["extra.typ", "main.typ", "new.typ", "same.typ"]
    );
    assert_eq!(g.text("main.typ"), graces);

    // She goes ahead.
    let forced = json!({ "commit": then });
    let done = ada.post(&restore, forced).await.json();
    let restored = |path: &str| {
        let files = done["files"].as_array().unwrap().iter();
        files.clone().find(|f| f["path"] == path).unwrap()["saved"].clone()
    };
    assert_eq!(
        support::names(&done["files"]),
        ["extra.typ", "main.typ", "new.typ", "other.typ"]
    );
    assert_eq!(session.files().await, ["main.typ", "other.typ", "same.typ"]);
    assert_eq!(session.read("other.typ").await.text(), "Other.\n");
    g.shows("main.typ", "= Title\n").await;
    // What it replaced is kept: Grace's typing, and the files that went.
    let kept = restored("main.typ");
    let saved = async |path: &str| ada.saved_file("docs", kept.as_str().unwrap(), path).await;
    assert_eq!(saved("main.typ").await, graces);
    assert_eq!(saved("new.typ").await, "New.\n");
    assert_eq!(saved("extra.typ").await, "Extra.\n");
    // One restore is one entry.
    let entries = ada.log("docs", "saved", "").await;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], kept);
    assert_eq!(
        support::names(&entries[0]["files"]),
        ["extra.typ", "main.typ", "new.typ"]
    );
    assert_eq!(restored("other.typ"), Value::Null);
    // Grace is told who did it.
    assert!(
        g.until(|g| !g.notices.is_empty()).await,
        "Grace was never told"
    );
    assert_eq!(g.notices[0]["type"], "restored_all");
    assert_eq!(g.notices[0]["commit"], then);
    assert_eq!(g.notices[0]["by"]["name"], "Ada");
    assert_eq!(g.notices[0]["files"], done["files"]);

    // They are uncommitted edits; committing them puts main back as it was.
    assert_eq!(
        session.view().await["changes"],
        json!([
            { "path": "main.typ", "kind": "modified" },
            { "path": "new.typ", "kind": "deleted" },
            { "path": "other.typ", "kind": "added" },
        ])
    );
    assert_eq!(remote.read("main.typ").unwrap(), "= Changed title\n");
    session.commit("Back to the start").await.ok();
    for (path, text) in files {
        assert_eq!(remote.read(path).unwrap(), text);
    }
    assert_eq!(remote.read("new.typ"), None);
    assert_eq!(remote.read("extra.typ"), None);

    // Nothing differs now, so nothing happens.
    assert_eq!(
        ada.post(&restore, json!({ "commit": then })).await.json(),
        json!({ "files": [] })
    );
    // Not for people who can only view, and only to a commit of the history.
    let reader = app.sign_in("reader").await;
    reader
        .post(&restore, json!({ "commit": then }))
        .await
        .expect(StatusCode::FORBIDDEN);
    let unknown = json!({ "commit": "0123456789012345678901234567890123456789" });
    ada.post(&restore, unknown)
        .await
        .expect(StatusCode::NOT_FOUND);
}

/// What is remembered from reading the history once still gives the right
/// answer the next time, also after another commit.
#[tokio::test]
async fn reading_the_history_again_gives_the_same_commits() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    remote.push("Notes", &[("notes.typ", "Notes.\n")]);
    session.saved("notes.typ", "Notes.\n").await;

    let log = "/api/w/docs/log";
    let first = ada.get(log).await.json();
    assert_eq!(support::names(&first["entries"][0]["files"]), ["notes.typ"]);
    assert_eq!(ada.get(log).await.json(), first);

    session.write("main.typ", "= After\n").await.ok();
    session.commit("After").await.ok();
    let after = ada.get(log).await.json();
    assert_eq!(support::names(&after["entries"][0]["files"]), ["main.typ"]);
    assert_eq!(after["entries"][1], first["entries"][0]);
}

/// With nobody editing, the history still shows what was just pushed, in the
/// branch's order even if a computer's clock is wrong. Someone's commits are
/// found however their email address is written.
#[tokio::test]
async fn the_history_shows_outside_pushes_in_order() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let me = ada.get("/api/me").await.json();
    let log = async |query: &str| {
        let page = ada.get(&format!("/api/w/docs/log{query}")).await.json();
        summaries(&page["entries"])
    };
    assert_eq!(log("").await, ["Initial files"]);

    remote.push_signed("Clock behind", "Ada@Example.org", 1_000_000_000);
    remote.push("After it", &[("main.typ", "= After\n")]);
    let newest_first = ["After it", "Clock behind", "Initial files"];
    assert_eq!(log("").await, newest_first);
    let person = format!("?person={}", me["id"].as_str().unwrap());
    assert_eq!(log(&person).await, ["Clock behind"]);

    remote.push("One more", &[("main.typ", "= More\n")]);
    let of_file = ada.log("docs", "commit", "path=main.typ").await;
    assert_eq!(of_file[0]["summary"], "One more");
}

/// Other branches' commits are listed with the branch's name on the newest,
/// can be opened, and go when the branch does. Its place can be taken by one
/// inside its name.
#[tokio::test]
async fn the_history_shows_other_branches() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let start = remote.head();
    remote.push("Try a layout", &[("main.typ", "= Layout\n")]);
    let tip = remote.push("Try a font", &[("main.typ", "= Font\n")]);
    remote.branch("trial", tip);
    remote.branch("same", start);
    remote.force(start);
    remote.push("On main", &[("notes.typ", "Notes.\n")]);

    let log = async |query: &str| ada.get(&format!("/api/w/docs/log{query}")).await.json();
    let page = log("").await;
    let of = |summary: &str| {
        let entries = page["entries"].as_array().unwrap();
        let entry = entries.iter().find(|entry| entry["summary"] == summary);
        let entry = entry.unwrap();
        (entry["branches"].clone(), entry["aside"].clone())
    };
    assert_eq!(page["entries"].as_array().unwrap().len(), 4);
    assert_eq!(of("Try a font"), (json!(["trial"]), json!(true)));
    assert_eq!(of("Try a layout"), (json!([]), json!(true)));
    assert_eq!(of("On main"), (json!([]), json!(false)));
    assert_eq!(of("Initial files"), (json!(["same"]), json!(false)));
    assert_eq!(summaries(&log("?q=trial").await["entries"]), ["Try a font"]);
    let of_file = log("?path=main.typ").await;
    assert_eq!(summaries(&of_file["entries"]), ["Initial files"]);

    let file = format!("/api/w/docs/history/{tip}/files/main.typ");
    assert_eq!(ada.get(&file).await.text(), "= Font\n");

    let entry = ada.get(&format!("/api/w/docs/log/{tip}")).await.json();
    assert_eq!(entry["aside"], true);
    assert_eq!(entry["branches"], json!(["trial"]));

    remote.delete_branch("trial");
    remote.branch("trial/two", start);
    let page = log("").await;
    assert_eq!(summaries(&page["entries"]), ["On main", "Initial files"]);
    assert_eq!(page["entries"][1]["branches"], json!(["same", "trial/two"]));
    ada.get(&file).await.refused(StatusCode::NOT_FOUND);
}

/// With main renamed, a push to its new name is still listed, with a session
/// open and without.
#[tokio::test]
async fn the_history_shows_other_branches_when_main_is_gone() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    for name in ["read", "edited"] {
        let remote = app.workspace(name, FILES).await;
        let log = format!("/api/w/{name}/log");
        ada.get(&log).await.expect(StatusCode::OK);
        if name == "edited" {
            ada.start_session(name).await;
        }
        let start = remote.head();
        let tip = remote.push("After the rename", &[("main.typ", "= New\n")]);
        remote.force(start);
        remote.branch("renamed", tip);
        remote.delete_branch("main");
        let listed = support::eventually(async || {
            let page = ada.get(&log).await.expect(StatusCode::OK).json();
            summaries(&page["entries"]) == ["After the rename", "Initial files"]
        });
        assert!(listed.await, "{name}");
    }
}

/// A branch that starts from a commit a merge brought in, which isn't listed,
/// joins the graph where that one's own branch started.
#[tokio::test]
async fn a_branch_from_a_merged_one_joins_where_that_one_started() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let start = remote.head();
    let draft = remote.push("Draft", &[("main.typ", "= Draft\n")]);
    remote.push("Revise", &[("main.typ", "= Revised\n")]);
    let revision = remote.push("Revise again", &[("main.typ", "= Final\n")]);
    remote.branch("revision", revision);
    remote.force(start);
    remote.push("On main", &[("notes.typ", "Notes.\n")]);
    remote.merge("Merge draft", draft);

    let page = ada.get("/api/w/docs/log").await.json();
    let of = |summary: &str| {
        let entries = page["entries"].as_array().unwrap();
        let entry = entries.iter().find(|entry| entry["summary"] == summary);
        entry.unwrap().clone()
    };
    assert_eq!(page["entries"].as_array().unwrap().len(), 5);
    assert_eq!(of("Revise")["parent"], draft.to_string());
    assert_eq!(of("Revise")["joins"], start.to_string());
    assert_eq!(of("Revise again")["joins"], Value::Null);
    assert_eq!(of("Merge draft")["joins"], Value::Null);
}

/// A path that was a file is a folder now, and the other way round: restoring
/// one file or everything puts back what was there, and saves what goes.
#[tokio::test]
async fn a_file_that_became_a_folder_can_be_restored_and_back() {
    let app = App::start().await;
    let remote = app
        .workspace("docs", &[("notes", "A file.\n"), ("b/x.typ", "In b.\n")])
        .await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let original = remote.head().to_string();

    let opened = session.open_commit().await;
    session.remove("notes").await.ok();
    graces.write("notes/a.typ", "Grace's.\n").await.ok();
    session.remove("b/x.typ").await.ok();
    session.write("b", "A file now.\n").await.ok();
    session.commit("Swap").await.ok();
    let swapped = remote.head().to_string();
    let mut live = graces.live().await;
    live.open("notes/a.typ").await;
    live.open("b").await;
    live.append("notes/a.typ", "More.\n").await;
    session.saved("notes/a.typ", "Grace's.\nMore.\n").await;

    // Ada committed the folder that would go, and Grace wrote in it.
    let body = json!({ "path": "notes", "commit": original, "seen": opened });
    let warned = session
        .post("restore", body)
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(warned["changed"][0]["edited_by"], json!(["Ada", "Grace"]));

    for path in ["notes", "b/x.typ"] {
        let body = json!({ "path": path, "commit": original });
        session.post("restore", body).await.ok();
    }
    assert_eq!(session.files().await, ["b/x.typ", "notes"]);
    assert_eq!(session.read("notes").await.text(), "A file.\n");
    assert_eq!(session.read("b/x.typ").await.text(), "In b.\n");
    for (path, was) in [("notes/a.typ", "Grace's.\nMore.\n"), ("b", "A file now.\n")] {
        let query = format!("path={path}");
        let saved = ada.log("docs", "saved", &query).await;
        let content = ada.saved("docs", &saved[0]["id"]).await;
        assert_eq!(content, was, "{path}");
    }

    // One of the two can be committed without the other.
    session.commit_only("Notes", &["notes"]).await.ok();
    assert_eq!(remote.read("notes").unwrap(), "A file.\n");
    assert_eq!(remote.read("b").unwrap(), "A file now.\n");
    assert_eq!(session.files().await, ["b/x.typ", "notes"]);

    let body = json!({ "commit": swapped });
    session.post("restore-all", body).await.ok();
    assert_eq!(session.files().await, ["b", "notes/a.typ"]);
    let body = json!({ "commit": original });
    session.post("restore-all", body).await.ok();
    assert_eq!(session.files().await, ["b/x.typ", "notes"]);
}

/// Restoring puts back links and executable files as they were, also through
/// a commit of only some files.
#[tokio::test]
async fn a_restored_link_is_a_link_and_a_restored_script_can_run() {
    let app = App::start().await;
    let files = [("main.typ", "= Title\n"), ("run.sh", "echo hi\n")];
    let remote = app.workspace("docs", &files).await;
    remote.make_executable("Script", "run.sh");
    let original = remote.link("Link", "link.typ", "main.typ").to_string();
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let paths = ["link.typ", "run.sh"];

    for all in [false, true] {
        for path in paths {
            session.remove(path).await.ok();
            session.write(path, "Plain.\n").await.ok();
        }
        session.commit("Plain").await.ok();
        assert!(!remote.is_link_at(remote.head(), "link.typ"));

        if all {
            let body = json!({ "commit": original });
            session.post("restore-all", body).await.ok();
        } else {
            for path in paths {
                let body = json!({ "path": path, "commit": original });
                session.post("restore", body).await.ok();
            }
        }
        session.write("other.typ", "Left out.\n").await.ok();
        session.commit_only("Restore", &paths).await.ok();
        assert!(remote.is_link_at(remote.head(), "link.typ"));
        assert!(remote.is_executable_at(remote.head(), "run.sh"));
        assert_eq!(remote.read("link.typ").unwrap(), "main.typ");
    }
}

/// The script reads the same as on main; only whether it can run differs.
#[tokio::test]
async fn restoring_only_the_executable_bit_can_be_committed() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("run.sh", "echo hi\n")]).await;
    let plain = remote.head();
    let original = remote.make_executable("Script", "run.sh").to_string();
    remote.commit_tree_of("Not a script", plain);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    let body = json!({ "path": "run.sh", "commit": original });
    session.post("restore", body).await.ok();
    // Follow an outside push first, then commit.
    remote.push("Outside", &[("other.typ", "Other.\n")]);
    session.saved("other.typ", "Other.\n").await;
    session.commit("Script again").await.ok();
    assert!(remote.is_executable_at(remote.head(), "run.sh"));
}

#[tokio::test]
async fn undoing_a_file_undoes_its_executable_bit_beside_later_edits() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("run.sh", "echo hi\n")]).await;
    let commit = remote.make_executable("Script", "run.sh").to_string();
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("run.sh", "echo hi\necho bye\n").await.ok();
    let body = json!({ "path": "run.sh", "commit": commit, "undo": true });
    session.post("restore", body).await.ok();
    session.commit("Not a script").await.ok();
    assert!(!remote.is_executable_at(remote.head(), "run.sh"));
    assert_eq!(remote.read("run.sh").unwrap(), "echo hi\necho bye\n");
}

#[tokio::test]
async fn undoing_a_file_undoes_its_executable_bit_where_the_text_clashes() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("run.sh", "echo hi\n")]).await;
    let old = remote.head();
    remote.push("Edit", &[("run.sh", "echo hey\n")]);
    let script = remote.make_executable("Script", "run.sh");
    remote.commit_tree_of("Back", old);
    let commit = remote.commit_tree_of("Both", script).to_string();
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("run.sh", "echo hello\n").await.ok();
    let body = json!({ "path": "run.sh", "commit": commit, "undo": true });
    let done = session.post("restore", body).await.json();
    assert_eq!(done["conflict"]["kind"], "markers");
    session.write("run.sh", "echo hello, hi\n").await.ok();
    session.commit("Not a script").await.ok();
    assert!(!remote.is_executable_at(remote.head(), "run.sh"));
}

/// Main takes the session's image but not its executable bit, then goes back.
#[tokio::test]
async fn a_reverted_image_stays_reverted_when_main_also_changed_its_mode() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let (old, new) = (b"\0old".as_slice(), b"\0new".as_slice());
    remote.push_bytes("New", &[("a.png", new)]);
    let restored = remote.make_executable("New runs", "a.png").to_string();
    remote.push_bytes("Old", &[("a.png", old)]);
    let runs = remote.make_executable("Runs", "a.png");
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let body = json!({ "path": "a.png", "commit": restored });
    session.post("restore", body).await.ok();
    session.write("main.typ", "= Mine\n").await.ok();

    remote.push_bytes("Same image", &[("a.png", new), ("one.typ", b"1\n")]);
    session.saved("one.typ", "1\n").await;
    remote.commit_tree_of("Back", runs);
    session.commit("Mine").await.ok();
    assert_eq!(remote.read_bytes("a.png").unwrap(), old);
}

/// The session and main put files with the same content in the same place,
/// where a folder or nothing was: a file that can and can't run are the same
/// change, a link and a file are not.
#[tokio::test]
async fn main_adding_the_same_content_as_a_restored_file_is_followed() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    remote.push("Script", &[("build", "go\n")]);
    remote.make_executable("Runs", "build");
    let original = remote.link("Link", "link.typ", "main.typ").to_string();
    remote.delete("No link", "link.typ");
    remote.delete("No script", "build");
    remote.push("Folder", &[("build/a.typ", "A.\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    for path in ["build", "link.typ"] {
        let body = json!({ "path": path, "commit": original });
        session.post("restore", body).await.ok();
    }

    remote.delete("No folder", "build/a.typ");
    let files = &[
        ("build", "go\n"),
        ("link.typ", "main.typ"),
        ("one.typ", "1\n"),
    ];
    remote.push("The same", files);
    let mut changes = Value::Null;
    let followed = support::eventually(async || {
        changes = session.view().await["changes"].clone();
        support::names(&changes) == ["link.typ"]
    })
    .await;
    assert!(followed, "{changes}");
    assert_eq!(session.read("one.typ").await.text(), "1\n");
}

/// A version from before a file was renamed goes back into the file under the
/// name it has now, whether the rename is committed or not.
#[tokio::test]
async fn a_renamed_file_can_be_restored_to_before_its_rename() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    remote.push("First", &[("draft.typ", "First.\nAnd more.\n")]);
    let first = remote.head().to_string();
    let before_it = remote.parents(remote.head())[0].to_string();
    remote.push("Second", &[("draft.typ", "Second.\nAnd more.\n")]);
    let session = ada.start_session("docs").await;

    session.rename("draft.typ", "essay.typ").await.ok();
    // Another file taking the old name changes nothing.
    session.write("draft.typ", "Another.\n").await.ok();
    let body = json!({ "path": "essay.typ", "commit": first });
    session.post("restore", body.clone()).await.ok();
    assert_eq!(
        session.read("essay.typ").await.text(),
        "First.\nAnd more.\n"
    );
    session
        .write("essay.typ", "Second.\nAnd more.\n")
        .await
        .ok();
    session.remove("draft.typ").await.ok();
    session.commit("Rename the draft").await.ok();

    session.rename("essay.typ", "paper.typ").await.ok();
    let body = json!({ "path": "paper.typ", "commit": first });
    session.post("restore", body).await.ok();
    assert_eq!(
        session.read("paper.typ").await.text(),
        "First.\nAnd more.\n"
    );
    let files = session.files().await;
    assert!(!files.contains(&"draft.typ".to_owned()), "{files:?}");

    // Before it was there under any name.
    let body = json!({ "path": "paper.typ", "commit": before_it });
    session
        .post("restore", body)
        .await
        .expect(StatusCode::NOT_FOUND);
}

/// The history lists a version under the name the file had then. It goes back
/// into the file under its name now, not beside it.
#[tokio::test]
async fn a_version_restored_by_its_old_name_goes_into_the_renamed_file() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let first_text = "First.\nAnd more.\n";
    // Another file had the later name then.
    let files = [("draft.typ", first_text), ("essay.typ", "Another.\n")];
    remote.push("First", &files);
    let first = remote.head().to_string();
    remote.delete("Drop the other", "essay.typ");
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let by_old_name = json!({ "path": "draft.typ", "commit": first });

    session.rename("draft.typ", "essay.typ").await.ok();
    session.commit("Rename the draft").await.ok();
    let second_text = "Second.\nAnd more.\n";
    session.write("essay.typ", second_text).await.ok();
    session.commit("Edit the essay").await.ok();
    let restored = session.post("restore", by_old_name.clone()).await.json();
    assert_eq!(restored["path"], "essay.typ");
    assert_eq!(session.read("essay.typ").await.text(), first_text);
    let saved = restored["saved"].clone();

    // Also through a rename that isn't committed, and warned about under the new name.
    session.rename("essay.typ", "paper.typ").await.ok();
    let opened = session.open_commit().await;
    let hers = format!("{second_text}Grace's.\n");
    graces.write("paper.typ", hers).await.ok();
    let mut warned = by_old_name.clone();
    warned["seen"] = opened;
    let refused = session
        .post("restore", warned)
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(refused["path"], "paper.typ");
    // Going ahead replaces the file she was warned about, also if there is a
    // new one under the old name by then.
    graces.write("draft.typ", "New.\n").await.ok();
    let mut confirmed = by_old_name.clone();
    confirmed["into"] = refused["path"].clone();
    session.post("restore", confirmed).await.ok();
    assert_eq!(session.read("paper.typ").await.text(), first_text);
    assert_eq!(session.read("draft.typ").await.text(), "New.\n");
    session.remove("draft.typ").await.ok();
    let body = json!({ "path": "essay.typ", "commit": saved });
    assert_eq!(
        session.post("restore", body).await.json()["path"],
        "paper.typ"
    );
    assert_eq!(session.read("paper.typ").await.text(), second_text);
    let files = session.files().await;
    let old = ["draft.typ", "essay.typ"].map(str::to_owned);
    assert!(!old.iter().any(|name| files.contains(name)), "{files:?}");

    // Another file was moved away from the name too: what is in them tells which is meant.
    session.write("essay.typ", "Unrelated.\n").await.ok();
    session.rename("essay.typ", "a.typ").await.ok();
    let restored = session.post("restore", by_old_name.clone()).await.json();
    assert_eq!(restored["path"], "paper.typ");
    assert_eq!(session.read("a.typ").await.text(), "Unrelated.\n");
    assert_eq!(session.read("paper.typ").await.text(), first_text);

    // A deleted file comes back under the name it had.
    session.remove("paper.typ").await.ok();
    session.commit("Delete the paper").await.ok();
    let restored = session.post("restore", by_old_name).await.json();
    assert_eq!(restored["path"], "draft.typ");
    assert_eq!(session.read("draft.typ").await.text(), first_text);
}

/// Grace edits a file and commits it, or deletes it, while Ada looks at an old
/// version: Ada is warned before she puts that version back, as she is while
/// Grace's edits are uncommitted.
#[tokio::test]
async fn a_restore_warns_about_edits_that_were_committed_or_deleted_the_file() {
    let app = App::start().await;
    let files = [("a.typ", "= A\n"), ("b.typ", "= B\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let original = remote.head().to_string();

    let opened = session.open_commit().await;
    graces.write("a.typ", "= Grace's A\n").await.ok();
    graces.commit("Grace's").await.ok();
    graces.remove("b.typ").await.ok();

    for path in ["a.typ", "b.typ"] {
        let body = json!({ "path": path, "commit": original, "seen": opened });
        let warned = session
            .post("restore", body)
            .await
            .refused(StatusCode::CONFLICT);
        assert_eq!(
            warned["changed"][0]["edited_by"],
            json!(["Grace"]),
            "{path}"
        );
    }
    let body = json!({ "commit": original, "seen": opened });
    let warned = session
        .post("restore-all", body)
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(support::names(&warned["changed"]), ["a.typ", "b.typ"]);

    // Not about edits from before she opened it.
    let opened = session.open_commit().await;
    let body = json!({ "path": "a.typ", "commit": original, "seen": opened });
    assert!(session.post("restore", body).await.json()["saved"].is_string());
}

/// Grace deletes one file of a folder and renames the folder, after committing
/// an edit to another: the deleted file's edits stay under its name, and the
/// others' go along to their new names.
#[tokio::test]
async fn a_restore_still_warns_after_the_folder_is_renamed() {
    let app = App::start().await;
    let files = [("notes/a.typ", "= A\n"), ("notes/b.typ", "= B\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let original = remote.head().to_string();

    let opened = session.open_commit().await;
    graces.write("notes/a.typ", "= Grace's A\n").await.ok();
    graces.commit("Grace's").await.ok();
    graces.remove("notes/b.typ").await.ok();
    graces.rename("notes", "archive").await.ok();
    graces.commit("Archive").await.ok();

    for path in ["notes/b.typ", "archive/a.typ"] {
        let body = json!({ "path": path, "commit": original, "seen": opened });
        let warned = session
            .post("restore", body)
            .await
            .refused(StatusCode::CONFLICT);
        assert_eq!(
            warned["changed"][0]["edited_by"],
            json!(["Grace"]),
            "{path}"
        );
    }
}

/// A push to main that changes the file counts like an edit in the session.
/// One to another file, or that leaves the file as it was, doesn't.
#[tokio::test]
async fn a_restore_warns_about_a_push() {
    let app = App::start().await;
    let files = [("a.typ", "= A\n"), ("b.typ", "= B\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let original = remote.head().to_string();
    session.write("b.typ", "= Ada's B\n").await.ok();

    let opened = session.open_commit().await;
    remote.push("Theirs", &[("a.typ", "= Their A\n")]);
    session.saved("a.typ", "= Their A\n").await;

    let of = |path: &str| json!({ "path": path, "commit": original, "seen": opened });
    let warned = session.post("restore", of("a.typ")).await;
    let warned = warned.refused(StatusCode::CONFLICT);
    let names = warned["changed"][0]["edited_by"].as_array().unwrap();
    assert_eq!(names.len(), 1);
    assert_ne!(names[0], "Ada");
    let done = session.post("restore", of("b.typ")).await.json();
    assert_eq!(done["changed"], true);
}

/// Turning a file into a folder isn't a clash with a push to other files.
#[tokio::test]
async fn a_file_made_into_a_folder_can_be_committed_after_a_push() {
    let app = App::start().await;
    let files = [("main.typ", "= Title\n"), ("chapters", "One file.\n")];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("chapters").await.ok();
    session.write("chapters/one.typ", "One.\n").await.ok();
    remote.push("Add a file", &[("other.typ", "Other.\n")]);
    session.saved("other.typ", "Other.\n").await;
    session.commit("Split").await.ok();
    assert_eq!(remote.read("chapters/one.typ").unwrap(), "One.\n");
}

/// A file that takes the place of a folder doesn't delete one that someone
/// adds to the folder meanwhile.
#[tokio::test]
async fn a_file_added_to_a_folder_restored_as_a_file_is_a_conflict() {
    let app = App::start().await;
    let files = [("main.typ", "= Title\n"), ("chapters", "One file.\n")];
    let remote = app.workspace("docs", &files).await;
    let then = remote.push("Edit", &[("main.typ", "= New title\n")]);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("chapters").await.ok();
    session.write("chapters/one.typ", "One.\n").await.ok();
    session.commit("Split").await.ok();

    let version = json!({ "commit": then.to_string() });
    session.post("restore-all", version).await.ok();
    remote.push(
        "Add two",
        &[("chapters/two.typ", "Two.\n"), ("other.typ", "Other.\n")],
    );
    session.saved("other.typ", "Other.\n").await;
    let clash = session
        .commit("One file again")
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(clash["conflicts"], json!(["chapters"]), "{clash}");
    assert_eq!(remote.read("chapters/two.typ").unwrap(), "Two.\n");
    session.resolve("chapters", "theirs").await.ok();
    assert_eq!(session.read("chapters/two.typ").await.text(), "Two.\n");
    assert_eq!(session.read("chapters/one.typ").await.text(), "One.\n");
}

/// A clash over a folder doesn't hide one over whether a script can run.
#[tokio::test]
async fn a_folder_clash_is_listed_with_one_over_the_executable_bit() {
    let app = App::start().await;
    let files = [("chapters", "One file.\n"), ("run.sh", "echo hi\n")];
    let remote = app.workspace("docs", &files).await;
    let plain = remote.head();
    let then = remote.make_executable("Script", "run.sh");
    remote.commit_tree_of("Not a script", plain);
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("chapters").await.ok();
    session.write("chapters/one.typ", "One.\n").await.ok();
    session.commit("Split").await.ok();

    let version = json!({ "commit": then.to_string() });
    session.post("restore-all", version).await.ok();
    remote.delete("Drop the script", "run.sh");
    remote.push(
        "Add two",
        &[("chapters/two.typ", "Two.\n"), ("other.typ", "Other.\n")],
    );
    session.saved("other.typ", "Other.\n").await;
    let clash = session
        .commit("As it was")
        .await
        .refused(StatusCode::CONFLICT);
    assert_eq!(clash["conflicts"], json!(["chapters", "run.sh"]), "{clash}");
    session.resolve("run.sh", "theirs").await.ok();
    session.resolve("chapters", "theirs").await.ok();
}

/// Whatever a file is called, the copy of it is listed under that name.
#[tokio::test]
async fn a_replaced_file_is_found_by_any_name() {
    let app = App::start().await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    for (path, url) in [
        ("two\nReplaced: lines", "two%0AReplaced%3A%20lines"),
        ("\"quoted\"", "%22quoted%22"),
        ("\"half", "%22half"),
    ] {
        session.write(url, "Text.\n").await.ok();
        let discarded = session.post("discard", json!({ "path": path })).await;
        let id = discarded.json()["saved"].as_str().unwrap().to_owned();
        let kept = ada.log("docs", "saved", &format!("path={url}")).await;
        assert_eq!(kept.len(), 1, "{path:?}");
        assert_eq!(kept[0]["id"], id);
        assert_eq!(support::names(&kept[0]["files"]), [path]);
        assert_eq!(ada.saved_file("docs", &id, url).await, "Text.\n");
    }
}

/// Only the files that were replaced can be read from the commit that has them:
/// the others are main's, which a force push can have taken off it for good.
#[tokio::test]
async fn a_saved_copy_does_not_show_the_files_around_it() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    let reader = app.sign_in("reader").await;
    let ada = app.staff("ada").await;
    let before = remote.head();
    let removed = remote.push("Oops", &[("secret.typ", "Password.\n")]);
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    let discard = json!({ "path": "main.typ" });
    let kept = session.post("discard", discard).await.json();
    let id = kept["saved"].as_str().unwrap().to_owned();
    remote.force(before);

    let secret = |commit: &str| format!("/api/w/docs/history/{commit}/files/secret.typ");
    let is_gone = async || {
        reader.get("/api/w/docs/main").await.ok();
        reader.get(&secret(&removed.to_string())).await.status == StatusCode::NOT_FOUND
    };
    assert!(support::eventually(is_gone).await);
    assert_eq!(reader.saved_file("docs", &id, "main.typ").await, "= Mine\n");
    for what in [
        "files",
        "files/secret.typ",
        "search?q=Password",
        "matches?q=Password",
        "uses",
    ] {
        let path = format!("/api/w/docs/history/{id}/{what}");
        reader.get(&path).await.refused(StatusCode::NOT_FOUND);
    }
    for (what, body) in [
        ("restore", json!({ "path": "secret.typ", "commit": id })),
        ("restore-all", json!({ "commit": id })),
    ] {
        session
            .post(what, body)
            .await
            .refused(StatusCode::NOT_FOUND);
    }
}

/// A saved copy stays that person's when they get another email address.
#[tokio::test]
async fn a_saved_copy_keeps_its_author_through_a_new_email() {
    let app = App::start().await;
    app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    let discard = json!({ "path": "main.typ" });
    session.post("discard", discard).await.ok();
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    sqlx::query("UPDATE users SET email = 'new@example.org' WHERE id = 'ada'")
        .execute(&mut db)
        .await
        .unwrap();

    let kept = ada.log("docs", "saved", "person=ada").await;
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0]["author"]["id"], "ada");
    let people = ada.get("/api/w/docs/log/people").await.json();
    assert_eq!(
        people
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p["id"] == "ada")
            .count(),
        1
    );
}

/// What was pushed since someone opened a version counts as newer too, also
/// for a restore that starts the session, and whatever its message is.
#[tokio::test]
async fn a_push_since_a_version_was_opened_is_not_replaced_unasked() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "Old.\n")]).await;
    let opened = remote.head().to_string();
    remote.push("Newer", &[("main.typ", "New.\n")]);
    remote.garble_message();
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    let body = json!({ "path": "main.typ", "commit": opened, "seen": opened });
    let refused = session.post("restore", body).await;
    let refused = refused.refused(StatusCode::CONFLICT);
    assert_eq!(refused["changed"][0]["edited_by"], json!(["Someone Else"]));
    assert_eq!(session.read("main.typ").await.text(), "New.\n");
}

/// Main's side of a conflict goes back into the file it was settled in, also
/// when another file has the name that main had for it.
#[tokio::test]
async fn a_side_is_restored_into_its_own_file() {
    let app = App::start().await;
    let text = |end: &str| format!("Alpha\nBravo\nCharlie\n{end}\n");
    let remote = app
        .workspace("docs", &[("draft.typ", &text("Delta"))])
        .await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.rename("draft.typ", "final.typ").await.ok();
    session.write("final.typ", text("Mine")).await.ok();
    let theirs = remote.push("Theirs", &[("draft.typ", &text("Theirs"))]);
    session.conflict("final.typ").await;
    session.resolve("final.typ", "mine").await.ok();
    session.commit("Settle").await.ok();
    let settled = remote.head().to_string();
    session.write("draft.typ", "Another draft.\n").await.ok();

    let of = json!({ "commit": settled, "path": "final.typ" });
    let restore = json!({ "path": "draft.typ", "commit": theirs.to_string(), "of": of });
    let restored = session.post("restore", restore).await.json();
    assert_eq!(restored["path"], "final.typ");
    assert_eq!(session.read("final.typ").await.text(), text("Theirs"));
    assert_eq!(session.read("draft.typ").await.text(), "Another draft.\n");
}

/// A tab from before `seen` asks with other fields. It is refused, rather than
/// taken to mean that anything may be replaced.
#[tokio::test]
async fn a_restore_from_an_older_tab_is_refused() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();

    let commit = remote.head().to_string();
    let check = json!({ "commit": commit, "as_of": "2026-01-01T00:00:00Z", "force": false });
    let mut file = check.clone();
    file["path"] = json!("main.typ");
    for (what, body) in [("restore", file), ("restore-all", check)] {
        let refused = session.post(what, body).await;
        assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    }
    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
}

/// A restore that fails changes nothing: a document left with the old text would
/// put that back over the restored one.
#[tokio::test]
async fn a_restore_that_fails_changes_nothing() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("main.typ", "= Mine\n").await.ok();
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    sqlx::raw_sql(
        "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
             AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE TRIGGER refuse BEFORE UPDATE OF last_activity_at ON edit_sessions
             FOR EACH ROW EXECUTE FUNCTION refuse()",
    )
    .execute(&mut db)
    .await
    .unwrap();

    let restore = json!({ "path": "main.typ", "commit": remote.head().to_string() });
    let failed = session.post("restore", restore).await;
    assert_eq!(failed.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(session.read("main.typ").await.text(), "= Mine\n");
    assert!(ada.log("docs", "saved", "").await.is_empty());
}

/// Undoing an added file that is gone already leaves the folder there now alone.
#[tokio::test]
async fn undoing_an_added_file_where_a_folder_is_now_changes_nothing() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.write("notes", "New\n").await.ok();
    session.commit("Add notes").await.ok();
    let added = remote.head().to_string();
    session.remove("notes").await.ok();
    session.write("notes/a.typ", "A\n").await.ok();

    let undo = json!({ "path": "notes", "commit": added, "undo": true });
    let undone = session.post("restore", undo).await.json();
    assert_eq!(undone["changed"], false);
    assert_eq!(session.read("notes/a.typ").await.text(), "A\n");
}
