//! A session's uncommitted changes when main changes too.

#[path = "../src/git/ops/onto/cases.rs"]
mod cases;
mod support;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::Command,
};

use cases::{CASES, Case, HELPERS, START, Step};
use futures_util::{StreamExt, stream};
use git2::{ObjectType, Oid, Repository, TreeWalkMode, TreeWalkResult};
use serde_json::Value;
use sqlx::{Connection, PgConnection};
use support::{App, Person, Remote, Session, eventually, names};

/// The files of a commit or tree, with what they hold and their mode.
type Files = BTreeMap<String, (Oid, i32)>;

fn files_of(repo: &Repository, tree: Oid) -> Files {
    let mut files = Files::new();
    let tree = repo.find_object(tree, None).unwrap().peel_to_tree();
    tree.unwrap()
        .walk(TreeWalkMode::PreOrder, |folder, entry| {
            if entry.kind() != Some(ObjectType::Tree) {
                let path = format!("{folder}{}", entry.name().unwrap());
                files.insert(path, (entry.id(), entry.filemode()));
            }
            TreeWalkResult::Ok
        })
        .unwrap();
    files
}

fn run(dir: &Path, script: &str) -> String {
    let output = Command::new("bash")
        .args(["-euc", script])
        .envs(["AUTHOR", "COMMITTER"].map(|who| (format!("GIT_{who}_NAME"), "Someone Else")))
        .envs(["AUTHOR", "COMMITTER"].map(|who| (format!("GIT_{who}_EMAIL"), "else@example.org")))
        .current_dir(dir)
        .output()
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{script}: {error}");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// A workspace that changes both on main and in a session, by scripts that run
/// in a checkout.
struct Sides<'a> {
    app: &'a App,
    session: Session<'a>,
    remote: Remote,
    /// A clone of the remote, on main.
    checkout: PathBuf,
}

impl<'a> Sides<'a> {
    async fn new(app: &'a App, person: &'a Person, name: &str, start: &str) -> Self {
        let checkout = app.path().join("checkouts").join(name);
        std::fs::create_dir_all(&checkout).unwrap();
        let remote = app.path().join("remotes/bmt").join(name);
        let remote = remote.display();
        let first = app.workspace(name, &[]).await;
        run(&checkout, &format!("git clone -q {remote} ."));
        push(&checkout, start);
        Self {
            app,
            session: person.start_session(name).await,
            remote: first,
            checkout,
        }
    }

    /// Someone else changes main, and the session follows.
    async fn change_main(&self, script: &str) {
        run(&self.checkout, "git pull -q");
        push(&self.checkout, script);
        let head = self.remote.head().to_string();
        let followed = eventually(async || self.session.view().await["main_commit"] == head).await;
        assert!(followed, "never followed main:\n{}", self.app.log());
    }

    /// Changes the session to what `script` makes of its files.
    async fn change_ours(&self, script: &str) {
        let (repo, start) = self.open_commit().await;
        let clone = repo.path().display();
        let ours = self.checkout.with_extension("ours");
        std::fs::create_dir_all(&ours).unwrap();
        let checkout = format!(
            "find . -mindepth 1 -delete; git clone -qn {clone} .; git fetch -q {clone} {start}"
        );
        run(&ours, &format!("{checkout}; git checkout -q {start}"));
        run(&ours, &format!("{HELPERS}{script}\ngit add -A"));
        let after = Oid::from_str(&run(&ours, "git write-tree")).unwrap();

        let moves = std::fs::read_to_string(self.checkout.with_extension("ours.moves")).unwrap();
        let mut before = files_of(&repo, start);
        for (from, to) in moves.lines().filter_map(|line| line.split_once(':')) {
            let is_moved = |path: &str| Path::new(path).starts_with(from);
            // The script may have made it only just before.
            if !before.keys().any(|path| is_moved(path)) {
                continue;
            }
            if before.remove(to).is_some() {
                self.session.remove(to).await.ok();
            }
            self.session.rename(from, to).await.ok();
            let renamed = before
                .into_iter()
                .map(|(path, file)| match is_moved(&path) {
                    true => (format!("{to}{}", &path[from.len()..]), file),
                    false => (path, file),
                });
            before = renamed.collect();
        }
        let after = files_of(&Repository::open(&ours).unwrap(), after);
        let is_in_the_way = |path: &str| {
            let inside = |a: &str, b: &str| a.strip_prefix(b).is_some_and(|a| a.starts_with('/'));
            after.keys().any(|to| inside(to, path) || inside(path, to))
        };
        let gone = before.keys().filter(|path| !after.contains_key(*path));
        let (first, last): (Vec<_>, Vec<_>) = gone.partition(|path| is_in_the_way(path));
        for path in first {
            self.session.remove(path).await.ok();
        }
        for (path, file) in &after {
            if before.get(path) != Some(file) {
                let content = std::fs::read(ours.join(path)).unwrap();
                self.session.write(path, content).await.ok();
            }
        }
        for path in last {
            self.session.remove(path).await.ok();
        }
    }

    /// The server's clone and the session's open commit.
    async fn open_commit(&self) -> (Repository, Oid) {
        let mut db = PgConnection::connect(&self.app.db).await.unwrap();
        let (workspace, open): (uuid::Uuid, String) =
            sqlx::query_as("SELECT workspace_id, open_commit FROM edit_sessions WHERE id = $1")
                .bind(self.session.id.parse::<uuid::Uuid>().unwrap())
                .fetch_one(&mut db)
                .await
                .unwrap();
        let clone = self.app.path().join(format!("data/repos/{workspace}.git"));
        let repo = Repository::open_bare(clone).unwrap();
        (repo, Oid::from_str(&open).unwrap())
    }
}

/// Runs `script` in the checkout and pushes what it does to main.
fn push(checkout: &Path, script: &str) {
    run(checkout, &format!("{HELPERS}{script}\ngit add -A"));
    let commit = "git commit -q --allow-empty -m Theirs && git push -q origin HEAD:main";
    run(checkout, commit);
}

/// A conflict as `path|main|ours`, with `-` for a side that has nothing.
fn shown(conflict: &Value) -> String {
    let side = |side: &str, name| match conflict[side]["kind"] == "deleted" {
        true => "-",
        false => name,
    };
    let path = conflict["path"].as_str().unwrap();
    format!("{path}|{}|{}", side("theirs", "main"), side("mine", "ours"))
}

/// The same for a conflict as the cases have it: `base|main|ours`.
fn listed(conflict: &str) -> String {
    let sides: Vec<&str> = conflict.split('|').collect();
    let (main, ours) = (sides[1], sides[2]);
    match (main, ours) {
        (main, "-") => format!("{main}|main|-"),
        ("-", ours) => format!("{ours}|-|ours"),
        (_, ours) => format!("{ours}|main|ours"),
    }
}

/// What is wrong with how a case comes out.
async fn check(app: &App, person: &Person, name: &str, case: &Case) -> Vec<String> {
    let start = format!("{START}\n{}", case.also);
    let sides = Sides::new(app, person, name, &start).await;
    for step in case.steps {
        match step {
            Step::Us(script) => sides.change_ours(script).await,
            Step::Main(script) => sides.change_main(script).await,
        }
    }

    let mut wrong = Vec::new();
    let mut expect = |holds: bool, what: String| {
        if !holds {
            wrong.push(what);
        }
    };
    let view = sides.session.view().await;
    let conflicts = view["conflicts"].as_array().unwrap();
    let conflicts: BTreeSet<String> = conflicts.iter().map(shown).collect();
    let expected = case.conflicts.iter().map(|c| listed(c)).collect();
    expect(
        conflicts == expected,
        format!("the conflicts are {conflicts:?}"),
    );
    let (repo, open) = sides.open_commit().await;
    let ours = files_of(&repo, open);
    let main = files_of(&repo, sides.remote.head());
    let has = |path: &str, text: &str| {
        let blob = ours.get(path).and_then(|(id, _)| repo.find_blob(*id).ok());
        blob.is_some_and(|blob| String::from_utf8_lossy(blob.content()).contains(text))
    };
    for (path, text) in case.here {
        expect(has(path, text), format!("{path} doesn't have {text:?}"));
    }
    for (path, text) in case.not_here {
        expect(!has(path, text), format!("{path} has {text:?}"));
    }
    for path in case.gone {
        expect(!ours.contains_key(*path), format!("{path} is still here"));
    }
    for path in case.as_on_main {
        let same = ours.get(*path) == main.get(*path);
        expect(same, format!("{path} isn't as on main"));
    }

    // Once settled, everything can be committed. A file can't be kept over a
    // folder of main's.
    let mut kept = true;
    for path in names(&view["conflicts"]) {
        if !sides
            .session
            .resolve(&path, "mine")
            .await
            .status
            .is_success()
        {
            kept = false;
            sides.session.resolve(&path, "theirs").await.ok();
        }
    }
    let (_, settled) = sides.open_commit().await;
    let settled = files_of(&repo, settled);
    expect(
        !kept || settled == ours,
        "keeping ours changed our files".to_owned(),
    );
    let view = sides.session.view().await;
    expect(
        names(&view["conflicts"]).is_empty(),
        format!("not settled: {}", view["conflicts"]),
    );
    if !names(&view["changes"]).is_empty() {
        sides.session.commit("Ours").await.ok();
    }
    run(&sides.checkout, "git pull -q");
    let checkout = Repository::open(&sides.checkout).unwrap();
    expect(
        files_of(&checkout, sides.remote.head()) == settled,
        "what was committed isn't what we had".to_owned(),
    );
    wrong
}

/// The cases of the merge rules, through a session: here every save moves the
/// open commit onto main, not only each step. Those where we make a link are
/// left out, as a session can't.
#[tokio::test(flavor = "multi_thread")]
async fn each_case_comes_out_as_expected_in_a_session() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let makes_link = |step: &Step| matches!(step, Step::Us(script) if script.contains("ln -s"));
    let cases = CASES.iter().enumerate();
    let cases = cases.filter(|(_, case)| !case.steps.iter().any(makes_link));
    let failed: Vec<String> = stream::iter(cases)
        .map(async |(index, case)| {
            let wrong = check(&app, &ada, &format!("case-{index}"), case).await;
            (!wrong.is_empty()).then(|| format!("{}: {}", case.name, wrong.join("; ")))
        })
        .buffer_unordered(8)
        .filter_map(async |failed| failed)
        .collect()
        .await;
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

/// A file that is open and not changed goes along when main moves it: the same
/// document, so what is typed meanwhile and where the cursors are stay right.
#[tokio::test]
async fn an_open_file_that_main_moves_keeps_its_document() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let mut live = sides.session.live().await;
    let text = live.open("forms/cover.typ").await;
    let document = live.id("forms/cover.typ");

    sides.change_main("git mv forms papers").await;
    assert!(
        live.until(|l| l.moved_to("forms/cover.typ").is_some())
            .await
    );
    assert_eq!(live.moved_to("forms/cover.typ"), Some("papers/cover.typ"));
    assert_eq!(live.id("papers/cover.typ"), document);
    live.append("papers/cover.typ", "Ours.\n").await;
    let after = format!("{text}Ours.\n");
    sides.session.saved("papers/cover.typ", &after).await;
    assert_eq!(sides.session.changes().await, ["papers/cover.typ"]);
}

/// Git doesn't say that they were renamed, so each is still the file it was.
#[tokio::test]
async fn open_files_that_main_swaps_get_each_others_text() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let mut live = sides.session.live().await;
    let texts = [live.open("a.typ").await, live.open("b.typ").await];
    let before = [live.id("a.typ"), live.id("b.typ")];

    sides
        .change_main("mv a.typ t; mv b.typ a.typ; mv t b.typ")
        .await;
    assert!(sides.session.changes().await.is_empty());
    let mut live = sides.session.live().await;
    assert_eq!(live.open("a.typ").await, texts[1]);
    assert_eq!(live.open("b.typ").await, texts[0]);
    let after = [live.id("a.typ"), live.id("b.typ")];
    assert_eq!(after, before);
}

/// Whoever edited a file is credited for it under the name main gave it.
#[tokio::test]
async fn editors_of_a_file_go_along_when_main_moves_it() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let graces = grace.session("docs", &sides.session.id);
    let edited = graces.read("forms/cover.typ").await.text() + "Grace's.\n";
    graces.write("forms/cover.typ", edited.clone()).await.ok();

    sides.change_main("git mv forms papers").await;
    assert_eq!(sides.session.changes().await, ["papers/cover.typ"]);
    assert_eq!(sides.session.read("papers/cover.typ").await.text(), edited);
    sides.session.commit("Ours").await.ok();
    let message = &sides.remote.log()[0].message;
    assert!(message.contains("Co-authored-by: Grace <"), "{message}");
}

/// The open commit, the documents and the editors move together or not at all.
#[tokio::test]
async fn a_session_that_cannot_move_onto_main_stays_as_it_was() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let mut live = sides.session.live().await;
    live.open("forms/cover.typ").await;
    live.open("a.typ").await;
    sides
        .session
        .write("forms/waiver.typ", "Ours.\n")
        .await
        .ok();
    let mut db = PgConnection::connect(&app.db).await.unwrap();
    let kept = async |db: &mut PgConnection| -> Vec<String> {
        let paths = "SELECT open_commit FROM edit_sessions
             UNION ALL (SELECT id::text FROM documents ORDER BY id)
             UNION ALL (SELECT file_id::text FROM open_commit_authors ORDER BY file_id)";
        sqlx::query_scalar(paths).fetch_all(db).await.unwrap()
    };
    let before = kept(&mut db).await;

    // The editors are what goes along last.
    sqlx::raw_sql(
        "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
             AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$;
         CREATE TRIGGER refuse BEFORE INSERT ON open_commit_authors
             FOR EACH ROW EXECUTE FUNCTION refuse();",
    )
    .execute(&mut db)
    .await
    .unwrap();
    push(
        &sides.checkout,
        "git mv forms papers; line papers/waiver.typ 3 MAIN",
    );
    let refused = eventually(async || app.log().contains("refused by the test")).await;
    assert!(refused, "{}", app.log());
    assert_eq!(kept(&mut db).await, before);

    sqlx::raw_sql("DROP TRIGGER refuse ON open_commit_authors")
        .execute(&mut db)
        .await
        .unwrap();
    sides.change_main("").await;
    let after = kept(&mut db).await;
    assert_ne!(after[0], before[0]);
    assert_eq!(after[1..], before[1..]);
    assert_eq!(sides.session.changes().await, ["papers/waiver.typ"]);
}

/// A file renamed in the session stays that file, whatever is in it.
#[tokio::test]
async fn a_moved_file_that_is_rewritten_is_the_same_file() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let shown = async || {
        let view = sides.session.view().await;
        let kinds = view["changes"].as_array().unwrap().iter();
        let kinds = kinds.map(|c| (c["path"].clone(), c["kind"].clone(), c["from"].clone()));
        kinds.collect::<Vec<_>>()
    };
    sides.session.rename("a.typ", "c.typ").await.ok();
    let renamed = ("c.typ".into(), "renamed".into(), "a.typ".into());
    assert_eq!(shown().await, std::slice::from_ref(&renamed));
    let text = sides.session.read("c.typ").await.text();
    sides
        .session
        .write("c.typ", text.clone() + "Ours.\n")
        .await
        .ok();
    assert_eq!(shown().await, std::slice::from_ref(&renamed));

    sides.session.write("c.typ", "Ours.\n").await.ok();
    assert_eq!(shown().await, [renamed]);

    // Making a file by hand that has what a deleted one had isn't moving it.
    sides.session.remove("c.typ").await.ok();
    sides.session.write("d.typ", text).await.ok();
    let gone = ("a.typ".into(), "deleted".into(), Value::Null);
    let new = ("d.typ".into(), "added".into(), Value::Null);
    assert_eq!(shown().await, [gone, new]);
}

/// Both renamed a file: the conflict says so, and either name can be taken.
/// History finds main's version under main's name.
#[tokio::test]
async fn a_file_both_renamed_gets_the_name_that_is_picked() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    for (from, ours, mains) in [("a.typ", "a2.typ", "a3.typ"), ("b.typ", "b2.typ", "b3.typ")] {
        sides.session.rename(from, ours).await.ok();
        sides.change_main(&format!("git mv {from} {mains}")).await;
        let conflict = sides.session.conflict(ours).await;
        assert_eq!(conflict["kind"], "sides");
        assert_eq!(conflict["theirs_path"], mains);
    }
    sides.session.resolve("a2.typ", "theirs").await.ok();
    sides.session.resolve("b2.typ", "mine").await.ok();
    let files = sides.session.files().await;
    let has = |path: &str| files.iter().any(|file| file == path);
    assert!(has("a3.typ") && !has("a2.typ"), "{files:?}");
    assert!(has("b2.typ") && !has("b3.typ"), "{files:?}");

    // Main's side is known also if the file is nothing like it any more.
    sides.session.write("b2.typ", "Rewritten.\n").await.ok();
    sides.session.commit("Ours").await.ok();
    assert_eq!(sides.remote.read("b3.typ"), None);
    let history = ada.log("docs", "commit", "path=b2.typ").await;
    let settled = &history[0]["resolved"];
    assert_eq!(settled["theirs"]["b2.typ"]["path"], "b3.typ");
    let theirs = &settled["theirs"]["b2.typ"];
    sides.session.post("restore", theirs.clone()).await.ok();
}

/// A choice between two names is about the names it was made looking at.
#[tokio::test]
async fn a_name_that_main_changes_again_has_to_be_picked_again() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    sides.session.rename("a.typ", "a2.typ").await.ok();
    sides.change_main("git mv a.typ a3.typ").await;
    let shown = sides.session.conflict("a2.typ").await;
    assert_eq!(shown["theirs_path"], "a3.typ");
    sides.session.rebase().await.ok();
    sides.change_main("git mv a3.typ a4.typ").await;
    let now = sides.session.conflict("a2.typ").await;
    assert_eq!(now["theirs_path"], "a4.typ");
    sides.session.rebase().await.ok();
    sides.session.settle("a2.typ", "theirs").await.ok();
    let files = sides.session.files().await;
    assert!(files.contains(&"a4.typ".to_owned()), "{files:?}");
}

/// Main puts a file where the session has a folder with a changed file: the
/// folder stays, and so do the documents of the other files in it.
#[tokio::test]
async fn an_open_file_in_a_folder_that_is_kept_stays_open() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    let mut live = sides.session.live().await;
    let text = live.open("forms/cover.typ").await;
    sides
        .session
        .write("forms/waiver.typ", "Ours.\n")
        .await
        .ok();

    sides.change_main("rm -r forms; txt forms flat").await;
    sides.session.conflict("forms").await;
    live.append("forms/cover.typ", "Ours.\n").await;
    let after = format!("{text}Ours.\n");
    sides.session.saved("forms/cover.typ", &after).await;
    assert!(live.lists("forms/cover.typ"));
}

/// The name main gave a file goes along with the one that was picked instead,
/// also when only the new one is chosen for a commit.
#[tokio::test]
async fn a_name_picked_over_mains_is_committed_as_one_rename() {
    let app = App::start().await;
    let ada = app.staff("ada").await;
    let sides = Sides::new(&app, &ada, "docs", START).await;
    sides.session.rename("a.typ", "a2.typ").await.ok();
    sides.session.write("b.typ", "Ours.\n").await.ok();
    sides.change_main("git mv a.typ a3.typ").await;
    sides.session.conflict("a2.typ").await;
    sides.session.resolve("a2.typ", "mine").await.ok();

    let chosen = sides.session.commit_only("Ours", &["a2.typ"]).await.json();
    assert!(chosen["commit"].is_string(), "{chosen}");
    assert!(sides.remote.read("a2.typ").is_some());
    assert_eq!(sides.remote.read("a3.typ"), None);
    assert_eq!(sides.session.changes().await, ["b.typ"]);
}
