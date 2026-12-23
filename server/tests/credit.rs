//! Who a commit names as co-authors.

mod support;

use serde_json::json;
use support::{App, Person, Remote, Session};

const FILES: &[(&str, &str)] = &[("a.typ", "A.\n"), ("b.typ", "B.\n")];

/// Git's own reading of a commit message's trailers, as `key: value` lines.
fn trailers(message: &str) -> Vec<String> {
    use std::io::Write;
    let mut git = std::process::Command::new("git")
        .args(["interpret-trailers", "--parse"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("git runs");
    let mut stdin = git.stdin.take().unwrap();
    stdin.write_all(message.as_bytes()).unwrap();
    drop(stdin);
    let out = git.wait_with_output().unwrap();
    let out = String::from_utf8(out.stdout).unwrap();
    out.lines().map(str::to_owned).collect()
}

fn co_authors(message: &str) -> Vec<String> {
    trailers(message)
        .into_iter()
        .filter_map(|line| line.strip_prefix("Co-authored-by: ").map(str::to_owned))
        .collect()
}

/// A commit credits the people who edited the files it takes, and nobody is
/// credited again for a file that was already committed.
#[tokio::test]
async fn a_commit_credits_only_those_who_edited_its_files() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    session.write("a.typ", "Ada's.\n").await.ok();
    graces.write("b.typ", "Grace's.\n").await.ok();

    // Ada commits her own file: Grace didn't touch it.
    session.commit_only("Only a", &["a.typ"]).await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);

    // Ada commits Grace's file: Grace wrote it.
    session.commit_only("Only b", &["b.typ"]).await.ok();
    let credited = co_authors(&remote.log()[0].message);
    assert_eq!(credited.len(), 1, "{credited:?}");
    assert!(credited[0].starts_with("Grace <"), "{credited:?}");

    // Grace's file is committed, so Ada's later work is Ada's alone.
    session.write("a.typ", "Ada's again.\n").await.ok();
    session.commit("Later").await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);
}

/// Renaming or deleting a file is that person's change, and a renamed file
/// chosen by its old name still credits those who edited it.
#[tokio::test]
async fn renaming_and_deleting_earn_credit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let credits_grace = |message: &str| {
        let credited = co_authors(message);
        credited.len() == 1 && credited[0].starts_with("Grace <")
    };

    graces.rename("a.typ", "renamed.typ").await.ok();
    session.commit_only("Rename", &["a.typ"]).await.ok();
    assert_eq!(remote.read("renamed.typ").as_deref(), Some("A.\n"));
    assert!(credits_grace(&remote.log()[0].message));

    // Under the old name there is something else now, and both had a part in that:
    // Grace took away what was there.
    graces.rename("renamed.typ", "moved.typ").await.ok();
    session.write("renamed.typ", "Ada's new file.\n").await.ok();
    session.commit_only("New file", &["renamed.typ"]).await.ok();
    assert!(credits_grace(&remote.log()[0].message));
    assert_eq!(remote.read("moved.typ"), None);
    graces.rename("moved.typ", "a.typ").await.ok();

    // Renamed and then deleted, it is the old name that goes: still Grace's.
    graces.rename("renamed.typ", "draft.typ").await.ok();
    graces.remove("draft.typ").await.ok();
    session.commit_only("Gone", &["renamed.typ"]).await.ok();
    assert_eq!(remote.read("renamed.typ"), None);
    assert!(credits_grace(&remote.log()[0].message));

    graces.remove("b.typ").await.ok();
    session.commit("Delete").await.ok();
    assert_eq!(remote.read("b.typ"), None);
    assert!(credits_grace(&remote.log()[0].message));
}

/// Restoring a file to the version it already has is not an edit.
#[tokio::test]
async fn a_restore_that_changes_nothing_earns_no_credit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    session.write("b.typ", "Ada's.\n").await.ok();
    let restore = json!({ "path": "a.typ", "commit": remote.head().to_string() });
    let restored = graces.post("restore", restore).await;
    assert_eq!(restored.json()["saved"], json!(null));
    assert_eq!(session.view().await["changes"].as_array().unwrap().len(), 1);

    session.commit("Ada's").await.ok();
    assert_eq!(co_authors(&remote.log()[0].message), [] as [&str; 0]);
}

/// Whoever writes the merged text of a conflict is credited for it, and git
/// reads the co-authors of a commit that settles a conflict.
#[tokio::test]
async fn settling_a_conflict_credits_whoever_wrote_the_result() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    session.write("a.typ", "Ada's.\n").await.ok();
    remote.push("Outside", &[("a.typ", "Main's.\n")]);
    let found = session.conflict("a.typ").await;

    let merged = json!({
        "path": "a.typ",
        "keep": "merged",
        "text": "Ada's and main's, by Grace.\n",
        "theirs_version": found["theirs_version"],
        "mine_version": found["mine_version"],
    });
    graces.post("resolve", merged).await.ok();
    session.commit("Settled").await.ok();

    let head = &remote.log()[0];
    assert_eq!(head.parents, 2);
    let credited = co_authors(&head.message);
    assert_eq!(credited.len(), 1, "{:?}", head.message);
    assert!(credited[0].starts_with("Grace <"), "{credited:?}");
    // The session's side stays Ada's: Grace only put the two together.
    let history = ada.log("docs", "commit", "path=a.typ").await;
    assert_eq!(history[0]["resolved"]["ours_by"], json!(["Ada"]));
    let read = trailers(&head.message);
    assert!(
        read.contains(&"Settled-conflict: a.typ".to_owned()),
        "{read:?}"
    );
}

/// Ada and Grace in a session of `docs`, where Ada commits.
struct Two {
    _app: App,
    remote: Remote,
    people: [Person; 2],
    session: String,
}

impl Two {
    async fn start(files: &[(&str, &str)]) -> Self {
        let app = App::start().await;
        let remote = app.workspace("docs", files).await;
        let people = [app.staff("ada").await, app.staff("grace").await];
        let session = people[0].start_session("docs").await.id;
        Self {
            _app: app,
            remote,
            people,
            session,
        }
    }

    fn ada(&self) -> Session<'_> {
        self.people[0].session("docs", &self.session)
    }

    fn grace(&self) -> Session<'_> {
        self.people[1].session("docs", &self.session)
    }

    /// Whether Grace is named in a commit of these files, or all.
    async fn credits_grace(&self, paths: Option<&[&str]>) -> bool {
        match paths {
            Some(paths) => self.ada().commit_only("Work", paths).await.ok(),
            None => self.ada().commit("Work").await.ok(),
        };
        let credited = co_authors(&self.remote.log()[0].message);
        assert!(credited.iter().all(|name| name.starts_with("Grace <")));
        !credited.is_empty()
    }
}

/// Someone who took their edit back has no part in what others did after.
#[tokio::test]
async fn an_edit_that_was_undone_earns_no_credit() {
    let two = Two::start(FILES).await;
    two.grace().write("a.typ", "Grace's.\n").await.ok();
    two.grace().write("a.typ", "A.\n").await.ok();
    two.ada().write("a.typ", "Ada's.\n").await.ok();
    assert!(!two.credits_grace(None).await);

    // The same for what was typed, and for a file that was added.
    let mut live = two.grace().live().await;
    live.open("b.typ").await;
    live.append("b.typ", "x").await;
    two.ada().saved("b.typ", "B.\nx").await;
    live.remove("b.typ", 3, 1).await;
    two.ada().saved("b.typ", "B.\n").await;
    two.grace().write("new.typ", "Grace's.\n").await.ok();
    two.grace().remove("new.typ").await.ok();
    two.ada().write("b.typ", "Ada's.\n").await.ok();
    two.ada().write("new.typ", "Ada's.\n").await.ok();
    assert!(!two.credits_grace(None).await);
}

/// Discarding someone's edits takes their credit too.
#[tokio::test]
async fn a_discarded_edit_earns_no_credit() {
    let two = Two::start(FILES).await;
    two.grace().write("a.typ", "Grace's.\n").await.ok();
    two.ada()
        .post("discard", json!({ "path": "a.typ" }))
        .await
        .ok();
    two.ada().write("a.typ", "Ada's.\n").await.ok();
    assert!(!two.credits_grace(None).await);
}

/// Taking main's version of a conflict leaves nothing of what others wrote.
#[tokio::test]
async fn an_edit_given_up_for_mains_version_earns_no_credit() {
    let two = Two::start(FILES).await;
    two.grace().write("a.typ", "Grace's.\n").await.ok();
    two.remote.push("Theirs", &[("a.typ", "Main's.\n")]);
    two.ada().conflict("a.typ").await;
    two.ada().resolve("a.typ", "theirs").await.ok();
    two.ada().write("b.typ", "Ada's.\n").await.ok();
    assert!(!two.credits_grace(Some(&["b.typ"])).await);
    two.ada().write("a.typ", "Ada's.\n").await.ok();
    assert!(!two.credits_grace(None).await);
}

/// Whoever deleted a file is credited, also when another takes its name.
#[tokio::test]
async fn a_deleted_file_keeps_its_credit_when_another_takes_its_name() {
    let two = Two::start(FILES).await;
    two.grace().remove("b.typ").await.ok();
    two.ada().rename("a.typ", "b.typ").await.ok();
    assert!(two.credits_grace(None).await);
}

/// Moved by someone else and then rewritten, a file is a deleted and an added
/// one. Who edited it before counts for both.
#[tokio::test]
async fn credit_goes_along_with_a_file_that_is_moved_and_rewritten() {
    for chosen in ["a.typ", "moved.typ"] {
        let two = Two::start(&[("a.typ", "One.\nTwo.\nThree.\nFour.\n")]).await;
        let edited = "One.\nTwo.\nThree.\nFour.\nGrace's.\n";
        two.grace().write("a.typ", edited).await.ok();
        two.ada().rename("a.typ", "moved.typ").await.ok();
        two.ada()
            .write("moved.typ", "Nothing like it.\n")
            .await
            .ok();
        assert!(two.credits_grace(Some(&[chosen])).await, "{chosen}");
    }
}

/// Text typed in a file that main moves meanwhile is credited where it went.
#[tokio::test]
async fn typing_in_a_file_that_main_moves_earns_credit() {
    let two = Two::start(&[("a.typ", "One.\nTwo.\nThree.\nFour.\n")]).await;
    let mut live = two.grace().live().await;
    live.open("a.typ").await;
    live.append("a.typ", "Grace's.\n").await;
    let text = two.remote.read("a.typ").unwrap();
    two.remote.rename("a.typ", "moved.typ", &text);
    let edited = text + "Grace's.\n";
    two.ada().saved("moved.typ", &edited).await;
    assert!(two.credits_grace(None).await);
}

/// Whoever deleted a file is credited where main has it now.
#[tokio::test]
async fn a_deletion_kept_after_main_moved_the_file_earns_credit() {
    let two = Two::start(FILES).await;
    two.grace().remove("a.typ").await.ok();
    two.remote.rename("a.typ", "moved.typ", "A.\n");
    two.ada().conflict("moved.typ").await;
    two.ada().resolve("moved.typ", "mine").await.ok();
    assert!(two.credits_grace(None).await);
}
