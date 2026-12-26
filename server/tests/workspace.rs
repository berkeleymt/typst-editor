//! One workspace: its single editing session, committing some of its files,
//! and browsing the default branch without a session.

mod support;

use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

use futures_util::future::join_all;
use reqwest::StatusCode;
use serde_json::{Value, json};
use support::{ADMINS, App, STAFF, names, without_ids};

const FILES: &[(&str, &str)] = &[
    (
        "main.typ",
        "#import \"lib/style.typ\": title\n#title[Handbook]\n\nWelcome.\n",
    ),
    ("lib/style.typ", "#let title(body) = text(20pt, body)\n"),
    ("notes.typ", "Notes.\n"),
];

#[tokio::test]
async fn pressing_edit_puts_everyone_in_the_same_session() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let mut people = Vec::new();
    for name in ["ada", "grace", "edsger", "barbara", "alan", "margaret"] {
        app.idp.person(name, &[STAFF]);
        people.push(app.sign_in(name).await);
    }

    // All six press Edit at the same moment.
    let presses = people
        .iter()
        .map(|p| p.post("/api/w/docs/sessions", json!({})));
    let answers: Vec<Value> = futures_util::future::join_all(presses)
        .await
        .into_iter()
        .map(|a| a.json())
        .collect();
    let id = answers[0]["id"].clone();
    assert!(answers.iter().all(|a| a["id"] == id), "{answers:?}");
    assert_eq!(answers.iter().filter(|a| a["created"] == true).count(), 1);
    let view = people[0].get("/api/w/docs").await.json();
    assert_eq!(view["sessions"].as_array().unwrap().len(), 1);

    // Committing doesn't end it: Edit afterwards joins the same session.
    let session = people[0].session("docs", id.as_str().unwrap());
    session.write("notes.typ", "Notes, edited.\n").await.ok();
    session.commit("Edit the notes").await.ok();
    let again = people[1]
        .post("/api/w/docs/sessions", json!({}))
        .await
        .json();
    assert_eq!(again, json!({ "id": id, "created": false }));
}

#[tokio::test]
async fn committing_chosen_files_leaves_the_rest_in_the_session() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    // Grace has a file open that won't be part of the commit.
    let mut g = graces.live().await;
    g.open("notes.typ").await;
    g.append("notes.typ", "Grace's unfinished thought.\n").await;
    session
        .saved("notes.typ", "Notes.\nGrace's unfinished thought.\n")
        .await;
    session.write("main.typ", "Rewritten.\n").await.ok();
    session.write("new.typ", "New.\n").await.ok();
    session.remove("lib/style.typ").await.ok();
    assert_eq!(
        session.changes().await,
        ["lib/style.typ", "main.typ", "new.typ", "notes.typ"]
    );

    // Not a changed file, or no files at all: nothing is committed.
    let before = remote.head();
    let mut files = session.ids(&["main.typ"]).await;
    files
        .as_array_mut()
        .unwrap()
        .push(json!(uuid::Uuid::new_v4()));
    for files in [files, json!([])] {
        session
            .post("commit", json!({ "message": "x", "files": files }))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    assert_eq!(remote.head(), before);

    // An edit, an added file and a deleted one; Grace's file stays behind.
    assert!(
        session
            .commit_only("Rework", &["main.typ", "new.typ", "lib/style.typ"])
            .await
            .json()["commit"]
            .is_string()
    );
    assert_eq!(remote.read("main.typ").unwrap(), "Rewritten.\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
    assert_eq!(remote.read("lib/style.typ"), None);
    assert_eq!(remote.read("notes.typ").unwrap(), "Notes.\n");
    assert_eq!(remote.log()[0].message.lines().next(), Some("Rework"));
    assert_eq!(remote.refs(), ["refs/heads/main"]);

    // The session still holds the rest, and Grace carries on in it undisturbed.
    assert_eq!(session.changes().await, ["notes.typ"]);
    assert_eq!(session.view().await["conflicts"], json!([]));
    g.append("notes.typ", "Finished.\n").await;
    let notes = "Notes.\nGrace's unfinished thought.\nFinished.\n";
    session.saved("notes.typ", notes).await;

    // A push to a committed file reaches the session; the uncommitted one is kept.
    remote.push("Outside", &[("main.typ", "Rewritten outside.\n")]);
    session.saved("main.typ", "Rewritten outside.\n").await;
    assert_eq!(session.read("notes.typ").await.text(), notes);

    // Later the rest is committed, crediting Grace, and nothing is left.
    assert!(session.commit("Notes").await.json()["commit"].is_string());
    assert_eq!(remote.read("notes.typ").unwrap(), notes);
    assert!(remote.log()[0].message.contains("Co-authored-by: Grace"));
    assert_eq!(session.view().await["changes"], json!([]));
    assert_eq!(
        session.post("commit", json!({})).await.json()["commit"],
        Value::Null
    );
}

/// Such a mark in front of `= Title` would make it plain text instead of a heading.
#[tokio::test]
async fn a_byte_order_mark_is_not_part_of_the_document() {
    let app = App::start().await;
    let check = "#context assert.eq(query(heading).len(), 1)\n";
    let marked = format!("\u{feff}= Title\n{check}");
    let including = format!("#include \"part.typ\"\n{check}");
    let files = [
        ("main.typ", marked.as_str()),
        ("part.typ", "\u{feff}= Part\n"),
        ("including.typ", &including),
    ];
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    for main in ["main.typ", "including.typ"] {
        let pdf = ada.get(&format!("{at}/pdf?main={main}")).await.ok();
        assert!(pdf.body.starts_with(b"%PDF"), "{main}");
    }

    // The editor counts the mark as a character, so the title's T is its fourth.
    let title = json!({ "main": "main.typ", "path": "main.typ", "line": 1, "column": 4 });
    let page = ada.post(&format!("{at}/jump/page"), title).await.json();
    let (x, y) = (page["x"].as_f64().unwrap(), page["y"].as_f64().unwrap());
    let click = json!({ "main": "main.typ", "page": 1, "x": x + 1.0, "y": y - 1.0 });
    let source = ada.post(&format!("{at}/jump/source"), click).await.json();
    assert_eq!((&source["line"], &source["column"]), (&json!(1), &json!(4)));
}

#[tokio::test]
async fn clicks_beside_turned_and_right_to_left_text_find_its_source() {
    let app = App::start().await;
    let text = "#set page(width: 400pt, height: 400pt, margin: 0pt)
#place(dx: 100pt, dy: 50pt)[שלום]
#place(dx: 100pt, dy: 150pt, scale(x: -100%)[Mirrored])
#place(dx: 150pt, dy: 250pt, rotate(-45deg, text(70pt)[M]))
#place(dx: 80pt, dy: 300pt)[Beside]
";
    app.workspace("docs", &[("main.typ", text)]).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;

    let column = |line: usize, word: &str| {
        let line = text.lines().nth(line - 1).unwrap();
        line[..line.find(word).unwrap()].chars().count() + 1
    };
    let (hebrew, mirrored) = (column(2, "שלום"), column(3, "Mirrored"));
    for (x, y, line, column) in [
        // Both start at their right edge.
        (300.0, 55.0, 2, hebrew),
        (50.0, 55.0, 2, hebrew + 4),
        (300.0, 155.0, 3, mirrored),
        (50.0, 155.0, 3, mirrored + 8),
        // Just below the lowest corner of the turned letter.
        (176.0, 316.0, 4, column(4, "M]")),
        // Within reach above or below it, though its closest point is further up.
        (220.0, 345.0, 4, column(4, "M]")),
        // Beside upright text, in the empty space a turned letter leaves around itself.
        (135.0, 304.0, 5, column(5, "Beside") + 6),
    ] {
        let click = json!({ "main": "main.typ", "page": 1, "x": x, "y": y });
        let source = ada.post(&format!("{at}/jump/source"), click).await.json();
        assert_eq!(source["line"], line, "at {x}, {y}: {source}");
        if line != 4 {
            assert_eq!(source["column"], column, "at {x}, {y}: {source}");
        }
    }
}

/// The editor counts an emoji as two columns.
#[tokio::test]
async fn jumps_count_columns_as_the_editor_does() {
    let app = App::start().await;
    let line = "#place(dx: 100pt)[😀😀]#place(dx: 200pt)[Walrus]";
    let text = format!("#set page(margin: 0pt)\n{line}\n");
    app.workspace("docs", &[("main.typ", &text)]).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;

    let before = &line[..line.find("Walrus").unwrap()];
    let column = before.encode_utf16().count() + 1;
    let click = json!({ "main": "main.typ", "page": 1, "x": 201.0, "y": 5.0 });
    let source = ada.post(&format!("{at}/jump/source"), click).await.json();
    assert_eq!(source["column"], column);
    let walrus = json!({ "main": "main.typ", "path": "main.typ", "line": 2, "column": column });
    let page = ada.post(&format!("{at}/jump/page"), walrus).await.json();
    assert_eq!(page["x"], 200.0);
}

#[tokio::test]
async fn jumping_from_a_chapter_heading_skips_the_table_of_contents() {
    let app = App::start().await;
    let files = [
        (
            "main.typ",
            "#set page(header: context query(heading).map(h => h.body).join())\n\
             #set page(footer: context query(heading).map(h => h.body).join())\n\
             #show heading: h => move(dy: -20pt, block(h.body))\n\
             #outline()\n#outline(target: figure)\n#pagebreak()\n#include \"one.typ\"\n\
             #pagebreak()\n#outline(target: figure)\n",
        ),
        (
            "whole-captions.typ",
            "#show outline.entry: it => it.element.caption\n\
             #outline(target: figure)\n#pagebreak()\n#include \"one.typ\"\n",
        ),
        (
            "bare-captions.typ",
            "#show figure: f => place(bottom, float: true, block(f.body + linebreak() + f.caption.body))\n\
             #outline(target: figure)\n#pagebreak()\n#include \"one.typ\"\n",
        ),
        (
            "one.typ",
            "= Check in\n\nBody text.\n\n== Desks\n\n#figure(placement: bottom, caption: [Floor plan], rect())\n",
        ),
    ];
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    let find_in = async |main: &str, line: u32, column: u32| {
        let place = json!({ "main": main, "path": "one.typ", "line": line, "column": column });
        let found = ada.post(&format!("{at}/jump/page"), place).await.json();
        (found["page"].clone(), found["y"].as_f64().unwrap())
    };
    let find = async |line, column| find_in("main.typ", line, column).await;
    let (page, chapter) = find(1, 5).await;
    let (_, body) = find(3, 2).await;
    let (section_page, section) = find(5, 6).await;
    assert_eq!((page, section_page), (json!(2), json!(2)));
    let (caption_page, caption) = find(7, 43).await;
    assert_eq!(caption_page, json!(2));
    assert!(caption > section);
    // Below the page's header, which also names both headings.
    assert!(chapter > 50.0 && chapter < body && body < section);

    // Entries that show the whole caption, and figures that show only its text.
    for main in ["whole-captions.typ", "bare-captions.typ"] {
        assert_eq!(find_in(main, 7, 43).await.0, json!(2), "{main}");
    }
}

/// The two places are 26 hours apart, so it is never the same day in both.
#[tokio::test]
async fn a_pdf_has_the_date_where_the_person_is() {
    let app = App::start().await;
    let today_at = |hours: i32| {
        format!("#assert.eq(datetime.today(), datetime.today(offset: {hours}))\nToday")
    };
    let (east, west) = (today_at(14), today_at(-12));
    app.workspace("docs", &[("east.typ", &east), ("west.typ", &west)])
        .await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    for (main, minutes) in [("east.typ", 840), ("west.typ", -720)] {
        let path = format!("{at}/pdf?main={main}&utc_offset={minutes}");
        let pdf = ada.get(&path).await.ok();
        assert!(pdf.body.starts_with(b"%PDF"), "{main}");
    }
}

/// A PDF opens in a tab of its own, which shows whatever the server answers.
#[tokio::test]
async fn what_keeps_a_pdf_from_being_made_is_readable() {
    let app = App::start().await;
    let files = [
        ("main.typ", "= Title\n#missing\n"),
        ("table.typ", "#json(\"data.json\")\n"),
        ("data.json", "{\n  \"a\": 1\n  \"b\": 2\n}\n"),
        ("marked.typ", "#csv(\"marked.csv\")\n"),
        ("marked.csv", "\u{feff}a,b\nc\nx,y\n"),
        ("windows.typ", "#csv(\"windows.csv\")\n"),
        ("windows.csv", "a,b\r\nc\r\n"),
        ("mac.typ", "#csv(\"mac.csv\")\n"),
        ("mac.csv", "a,b\rc\r"),
    ];
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    for (main, place) in [
        ("main", "main.typ, line 2: unknown variable: missing"),
        ("table", "data.json, line 3: failed to parse JSON"),
        ("marked", "marked.csv, line 2: failed to parse CSV"),
        ("windows", "windows.csv, line 2: failed to parse CSV"),
        ("mac", "mac.csv, line 2: failed to parse CSV"),
    ] {
        let answer = ada
            .get(&format!("{at}/pdf?main={main}.typ"))
            .await
            .expect(StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(answer.headers["content-type"], "text/plain; charset=utf-8");
        let text = String::from_utf8(answer.body).unwrap();
        let start = format!("Couldn't make {main}.pdf: the document has errors.\n\n{place}");
        assert!(text.starts_with(&start), "{text}");
    }
}

#[tokio::test]
async fn a_pdf_is_named_after_its_file_in_any_script() {
    let app = App::start().await;
    app.workspace(
        "docs",
        &[("试卷.typ", "Hello\n"), ("a \"b\".typ", "Hello\n")],
    )
    .await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    for (main, name) in [
        (
            "%E8%AF%95%E5%8D%B7.typ",
            "inline; filename=\"document.pdf\"; filename*=UTF-8''%E8%AF%95%E5%8D%B7.pdf",
        ),
        (
            "a%20%22b%22.typ",
            "inline; filename=\"a b.pdf\"; filename*=UTF-8''a%20%22b%22.pdf",
        ),
    ] {
        let path = format!("{at}/pdf?main={main}");
        let pdf = ada.get(&path).await.ok();
        assert_eq!(pdf.headers["content-disposition"], name);
    }
}

#[tokio::test]
async fn a_search_hit_shows_the_match_and_where_it_is() {
    let app = App::start().await;
    // Lower case, `İ` is a byte longer.
    let paragraph = format!(
        "  İ😀 {}Badger sett. {}",
        "word ".repeat(100),
        "word ".repeat(100)
    );
    let text = format!("= Title\n{paragraph}\n");
    app.workspace("docs", &[("main.typ", &text)]).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;

    let hits = ada
        .get(&format!("{at}/search?q=badger%20sett"))
        .await
        .json();
    let before = &paragraph[..paragraph.find("Badger").unwrap()];
    assert_eq!(hits[0]["line"], 2);
    assert_eq!(hits[0]["column"], before.encode_utf16().count() + 1);
    let shown = hits[0]["text"].as_str().unwrap();
    assert!(shown.contains("word Badger sett. word"), "{shown}");
    assert!(shown.chars().count() <= 201, "{shown}");
}

#[tokio::test]
async fn every_file_with_a_match_is_listed_with_how_many_it_has() {
    let app = App::start().await;
    let many = "badger ".repeat(300);
    app.workspace(
        "docs",
        &[
            ("a.typ", "Badger, badgers and BADGER.\nA badger_sett.\n"),
            ("b.typ", &many),
            ("c.typ", "Nothing.\n"),
            ("d.typ", "aaaa élan İx ΑΣ\n"),
        ],
    )
    .await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    let find = async |query: &str| -> Vec<(String, u64)> {
        let found = ada.get(&format!("{at}/matches?q={query}")).await.json();
        let files = found.as_array().unwrap().iter();
        files
            .map(|file| {
                let path = file["path"].as_str().unwrap().to_owned();
                (path, file["matches"].as_u64().unwrap())
            })
            .collect()
    };
    let one = |path: &str, matches| vec![(path.to_owned(), matches)];

    let (a, b) = (|n| ("a.typ".to_owned(), n), ("b.typ".to_owned(), 300));
    assert_eq!(find("badger").await, [a(4), b.clone()]);
    assert_eq!(find("badger&word=true").await, [a(2), b.clone()]);
    assert_eq!(find("badger&case=true").await, [a(2), b.clone()]);
    assert_eq!(find("Badger&case=true&word=true").await, one("a.typ", 1));
    // Marks around words don't have to stand alone.
    assert_eq!(find("%2C%20badgers&word=true").await, one("a.typ", 1));
    // Matches don't overlap.
    assert_eq!(find("aa").await, one("d.typ", 2));
    assert_eq!(find("lan&word=true").await, []);
    for letters in ["%C4%B0X", "%CE%B1%CF%83", "%CE%B1%CF%82"] {
        assert_eq!(find(letters).await, one("d.typ", 1), "{letters}");
    }
    assert_eq!(find("%20").await, []);
}

#[tokio::test]
async fn search_reads_the_encodings_excel_saves() {
    let app = App::start().await;
    let remote = app.workspace("docs", &[("main.typ", "= Title\n")]).await;
    let row = "name;café\n";
    let utf16: Vec<u8> = "\u{feff}"
        .encode_utf16()
        .chain(row.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    remote.push_bytes(
        "Add tables",
        &[
            ("ansi.csv", b"name;caf\xe9\n"),
            ("unicode.csv", &utf16),
            ("photo.jpg", b"\xff\xd8\xff\xe0\x10caf\xe9"),
            ("plot.pdf", b"%PDF-1.4\n%\xe2\xe3\n/Title (caf\xe9)\n"),
        ],
    );
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;

    let hits = ada.get(&format!("{at}/search?q=caf%C3%A9")).await.json();
    let found: Vec<_> = hits
        .as_array()
        .unwrap()
        .iter()
        .map(|hit| (hit["path"].as_str().unwrap(), hit["text"].as_str().unwrap()))
        .collect();
    let row = row.trim();
    assert_eq!(found, [("ansi.csv", row), ("unicode.csv", row)]);
}

#[tokio::test]
async fn main_can_be_browsed_without_a_session() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    app.idp.person("reader", &[]);
    app.set_role("docs", "user", "reader", "view").await;
    app.idp.person("stranger", &[]);
    let reader = app.sign_in("reader").await;
    let at = reader.browse("docs").await;

    let main = reader.get("/api/w/docs/main").await.json();
    assert_eq!(
        names(&main["files"]),
        ["lib/style.typ", "main.typ", "notes.typ"]
    );
    assert_eq!(main["commit"], remote.head().to_string());
    let file = format!("{at}/files/notes.typ");
    assert_eq!(reader.get(&file).await.text(), "Notes.\n");

    let hits = reader.get(&format!("{at}/search?q=welcome")).await.json();
    assert_eq!(hits[0]["path"], "main.typ");
    assert_eq!(hits[0]["line"], 4);

    let history = reader.log("docs", "commit", "path=notes.typ").await;
    assert_eq!(history[0]["summary"], "Initial files");

    let pdf = reader.get(&format!("{at}/pdf?main=main.typ")).await.ok();
    assert!(pdf.body.starts_with(b"%PDF"));
    let place = json!({ "main": "main.typ", "path": "main.typ", "line": 4, "column": 1 });
    let page = reader.post(&format!("{at}/jump/page"), place).await.json();
    assert_eq!(page["page"], 1);
    // A click on the preview leads to its source, also from the empty space beside the text.
    let (x, y) = (page["x"].as_f64().unwrap(), page["y"].as_f64().unwrap());
    for right in [2.0, 300.0] {
        let click = json!({ "main": "main.typ", "page": 1, "x": x + right, "y": y - 2.0 });
        let source = reader
            .post(&format!("{at}/jump/source"), click)
            .await
            .json();
        assert_eq!(source["path"], "main.typ");
        assert_eq!(source["line"], 4);
    }
    // The title is drawn by the template from what main.typ gives it.
    let title = json!({ "main": "main.typ", "page": 1, "x": x, "y": y - 30.0 });
    let source = reader
        .post(&format!("{at}/jump/source"), title)
        .await
        .json();
    assert_eq!(source["line"], 2);
    // Far from any text there is nothing to go to.
    let click = json!({ "main": "main.typ", "page": 1, "x": x, "y": y + 300.0 });
    let source = reader
        .post(&format!("{at}/jump/source"), click)
        .await
        .json();
    assert_eq!(source, json!(null));

    // A push made with nobody editing shows up when the files are listed again.
    remote.push("Add a file", &[("added.typ", "Added.\n")]);
    let main = reader.get("/api/w/docs/main").await.json();
    assert_eq!(
        names(&main["files"]),
        ["added.typ", "lib/style.typ", "main.typ", "notes.typ"]
    );
    let at = reader.browse("docs").await;
    let hits = reader.get(&format!("{at}/search?q=added.")).await.json();
    assert_eq!(hits[0]["path"], "added.typ");

    // Browsing needed no session and made none; a reader can't start one.
    assert_eq!(
        reader.get("/api/w/docs").await.json()["sessions"],
        json!([])
    );
    reader
        .post("/api/w/docs/sessions", json!({}))
        .await
        .expect(StatusCode::FORBIDDEN);
    // Someone with no access to the workspace sees none of it.
    let stranger = app.sign_in("stranger").await;
    for path in [
        "/api/w/docs/main",
        &format!("{at}/search?q=a"),
        &format!("{at}/pdf?main=main.typ"),
    ] {
        let status = stranger.get(path).await.status;
        assert!(
            status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN,
            "{path}: {status}"
        );
    }
    app.anonymous()
        .get("/api/w/docs/main")
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

/// Main changed a file the session also changed. Committing other files goes
/// through; the clash only stops a commit that includes that file.
#[tokio::test]
async fn a_conflict_in_a_file_left_out_does_not_block_the_commit() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;

    session.write("notes.typ", "Ada's notes.\n").await.ok();
    session
        .write("lib/style.typ", "#let title(body) = text(30pt, body)\n")
        .await
        .ok();
    remote.push("Outside", &[("notes.typ", "Main's notes.\n")]);
    session.conflict("notes.typ").await;

    session.commit("All").await.expect(StatusCode::CONFLICT);
    session
        .commit_only("Notes", &["notes.typ"])
        .await
        .expect(StatusCode::CONFLICT);

    assert!(
        session
            .commit_only("Bigger title", &["lib/style.typ"])
            .await
            .json()["commit"]
            .is_string()
    );
    assert_eq!(
        remote.read("lib/style.typ").unwrap(),
        "#let title(body) = text(30pt, body)\n"
    );
    assert_eq!(remote.read("notes.typ").unwrap(), "Main's notes.\n");

    // The clash is still there to settle, with Ada's version intact.
    let view = session.view().await;
    assert_eq!(names(&view["changes"]), ["notes.typ"]);
    assert_eq!(view["conflicts"][0]["path"], "notes.typ");
    let clash = &view["conflicts"][0]["parts"][0];
    assert_eq!(clash["mine"], "Ada's notes.\n");
    assert_eq!(clash["theirs"], "Main's notes.\n");
    session.resolve("notes.typ", "mine").await.ok();
    session.commit("Notes").await.ok();
    assert_eq!(remote.read("notes.typ").unwrap(), "Ada's notes.\n");
}

/// Instead of discarding the whole shared session, people drop one file's
/// uncommitted changes. What is dropped can be put back.
#[tokio::test]
async fn one_files_changes_can_be_discarded_and_recovered() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);

    // An edited file (which Grace has open), an added one, a deleted one, and one left alone.
    let mut g = graces.live().await;
    g.open("notes.typ").await;
    g.append("notes.typ", "Grace's draft.\n").await;
    session.saved("notes.typ", "Notes.\nGrace's draft.\n").await;
    session.write("new.typ", "New.\n").await.ok();
    session.remove("lib/style.typ").await.ok();
    session.write("main.typ", "Kept change.\n").await.ok();
    // Main has moved on in the edited file meanwhile.
    remote.push("Outside", &[("notes.typ", "Main's notes.\n")]);
    session.conflict("notes.typ").await;

    // Edited: back to main's version as it is now, for everyone, and Grace is told.
    let answer = session
        .post("discard", json!({ "path": "notes.typ" }))
        .await
        .json();
    assert_eq!(answer["discarded"], true);
    g.shows("notes.typ", "Main's notes.\n").await;
    assert!(
        g.until(|g| !g.notices.is_empty()).await,
        "Grace was never told"
    );
    assert_eq!(g.notices[0]["type"], "discarded");
    assert_eq!(g.notices[0]["path"], "notes.typ");
    assert_eq!(g.notices[0]["by"]["name"], "Ada");
    assert_eq!(g.notices[0]["saved"], answer["saved"]);
    let saved = grace.saved("docs", &answer["saved"]).await;
    assert_eq!(saved, "Notes.\nGrace's draft.\n");

    // Added: gone, but kept. Deleted: back, with nothing to keep.
    let added = session
        .post("discard", json!({ "path": "new.typ" }))
        .await
        .json();
    assert!(added["saved"].is_string());
    let deleted = session
        .post("discard", json!({ "path": "lib/style.typ" }))
        .await
        .json();
    assert_eq!(
        deleted,
        json!({ "discarded": true, "saved": null, "from": null })
    );
    assert_eq!(
        session.files().await,
        ["lib/style.typ", "main.typ", "notes.typ"]
    );
    assert_eq!(session.read("lib/style.typ").await.text(), FILES[1].1);

    // Only the file left alone is still a change, and nothing conflicts.
    let view = session.view().await;
    assert_eq!(names(&view["changes"]), ["main.typ"]);
    assert_eq!(view["conflicts"], json!([]));
    // A file the session hasn't changed: nothing happens.
    let untouched = session
        .post("discard", json!({ "path": "notes.typ" }))
        .await
        .json();
    assert_eq!(
        untouched,
        json!({ "discarded": false, "saved": null, "from": null })
    );

    // Grace gets her draft and the added file back from what was saved.
    graces
        .post(
            "restore",
            json!({ "path": "notes.typ", "commit": answer["saved"] }),
        )
        .await
        .ok();
    graces
        .post(
            "restore",
            json!({ "path": "new.typ", "commit": added["saved"] }),
        )
        .await
        .ok();
    g.shows("notes.typ", "Notes.\nGrace's draft.\n").await;
    assert_eq!(session.read("new.typ").await.text(), "New.\n");

    session.commit("Everything").await.ok();
    assert_eq!(
        remote.read("notes.typ").unwrap(),
        "Notes.\nGrace's draft.\n"
    );
    assert_eq!(remote.read("main.typ").unwrap(), "Kept change.\n");
    assert_eq!(remote.read("new.typ").unwrap(), "New.\n");
    assert!(remote.read("lib/style.typ").is_some());
}

/// A renamed file is one change: listed once, and committed or discarded as
/// a whole.
#[tokio::test]
async fn a_rename_is_one_change() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let changes = async || without_ids(&session.view().await["changes"]);

    // Renamed, then edited under the new name: still a rename.
    session.rename("notes.typ", "journal.typ").await.ok();
    session
        .write("journal.typ", "Notes.\nNow a journal.\n")
        .await
        .ok();
    assert_eq!(
        changes().await,
        json!([{ "path": "journal.typ", "kind": "renamed", "from": "notes.typ" }])
    );
    // Renamed again: it remembers where it started. Renamed back: no change of name at all.
    session.rename("journal.typ", "diary.typ").await.ok();
    assert_eq!(
        changes().await,
        json!([{ "path": "diary.typ", "kind": "renamed", "from": "notes.typ" }])
    );
    session.rename("diary.typ", "notes.typ").await.ok();
    assert_eq!(
        changes().await,
        json!([{ "path": "notes.typ", "kind": "modified" }])
    );
    // A new file that is renamed is just a new file.
    session.write("draft.typ", "Draft.\n").await.ok();
    session.rename("draft.typ", "essay.typ").await.ok();
    // A folder: one rename per file in it.
    session.rename("lib", "shared").await.ok();
    assert_eq!(
        changes().await,
        json!([
            { "path": "essay.typ", "kind": "added" },
            { "path": "notes.typ", "kind": "modified" },
            { "path": "shared/style.typ", "kind": "renamed", "from": "lib/style.typ" },
        ])
    );
    assert_eq!(
        ada.get("/api/w/docs").await.json()["sessions"][0]["changed"],
        json!(["essay.typ", "notes.typ", "shared/style.typ"])
    );

    // Committing a rename by either name takes both sides.
    assert!(
        session
            .commit_only("Move the styles", &["lib/style.typ"])
            .await
            .json()["commit"]
            .is_string()
    );
    assert_eq!(remote.read("lib/style.typ"), None);
    assert_eq!(remote.read("shared/style.typ").unwrap(), FILES[1].1);
    assert_eq!(names(&changes().await), ["essay.typ", "notes.typ"]);

    // Discarding a rename undoes it, and keeps the text under the name it goes back to.
    session.rename("notes.typ", "journal.typ").await.ok();
    let undone = session
        .post("discard", json!({ "path": "journal.typ" }))
        .await
        .json();
    assert_eq!(undone["discarded"], true);
    assert_eq!(undone["from"], "notes.typ");
    assert_eq!(
        session.files().await,
        ["essay.typ", "main.typ", "notes.typ", "shared/style.typ"]
    );
    assert_eq!(session.read("notes.typ").await.text(), "Notes.\n");
    assert_eq!(names(&changes().await), ["essay.typ"]);
    let kept = ada.log("docs", "saved", "path=notes.typ").await;
    assert_eq!(kept[0]["id"], undone["saved"]);
    let text = ada.saved("docs", &undone["saved"]).await;
    assert_eq!(text, "Notes.\nNow a journal.\n");
}

/// A conflict names the people in the session whose edits are on our side,
/// counted since the file was last committed.
#[tokio::test]
async fn a_conflict_says_who_edited_our_side() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    for name in ["ada", "grace", "edsger"] {
        app.idp.person(name, &[STAFF]);
    }
    let ada = app.sign_in("ada").await;
    let grace = app.sign_in("grace").await;
    let edsger = app.sign_in("edsger").await;
    let session = ada.start_session("docs").await;

    // Edsger edits the file and it is committed: his edits are no longer "ours to merge".
    let mut e = edsger.session("docs", &session.id).live().await;
    e.open("notes.typ").await;
    e.append("notes.typ", "Edsger.\n").await;
    session.saved("notes.typ", "Notes.\nEdsger.\n").await;
    session.commit("Edsger's line").await.ok();

    // Grace types in it and Ada uploads over it; main changes it too.
    let mut g = grace.session("docs", &session.id).live().await;
    g.open("notes.typ").await;
    g.append("notes.typ", "Grace.\n").await;
    session
        .saved("notes.typ", "Notes.\nEdsger.\nGrace.\n")
        .await;
    session
        .write("notes.typ", "Notes.\nEdsger.\nGrace.\nAda.\n")
        .await
        .ok();
    remote.push("Outside", &[("notes.typ", "Rewritten on main.\n")]);

    let conflict = session.conflict("notes.typ").await;
    let mut by: Vec<&str> = conflict["edited_by"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    by.sort();
    assert_eq!(by, ["Ada", "Grace"]);
    assert!(conflict["edited_by"][0]["id"].is_string());
    // All the changes are to this file.
    assert_eq!(session.view().await["edited_by"], conflict["edited_by"]);
}

/// A document that can't be compiled within the limits is refused, and
/// everyone else carries on.
#[tokio::test]
async fn a_document_that_exhausts_the_compiler_takes_nothing_down() {
    let nested = format!("#{}1{}", "(".repeat(200_000), ")".repeat(200_000));
    let app = App::start_with(&[("TYPST_TIMEOUT_SECS", "5")]).await;
    app.workspace(
        "docs",
        &[
            ("main.typ", "Hello\n"),
            ("nested.typ", &nested),
            ("huge.typ", "#let x = range(100000000000)\n"),
            ("endless.typ", "#while true { }\n#let f() = f()"),
            (
                "slow.typ",
                "#for i in range(100000) { for j in range(100000) { } }",
            ),
        ],
    )
    .await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    for file in ["nested.typ", "huge.typ", "endless.typ", "slow.typ"] {
        let path = format!("{at}/pdf?main={file}");
        let (refused, meanwhile) = tokio::join!(ada.get(&path), ada.get("/api/me"));
        meanwhile.expect(StatusCode::OK);
        refused.expect(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let pdf = ada.get(&format!("{at}/pdf?main=main.typ")).await.ok();
    assert!(pdf.body.starts_with(b"%PDF"));
}

/// Only the first click waits for the document to compile, or none if it was
/// prepared; an edit is still seen by the next one.
#[tokio::test]
async fn clicks_do_not_each_compile_the_document() {
    let app = App::start().await;
    let slow = "#let n = 0\n#while n < 9999 { n += 1; for i in range(200) { let _ = i } }\n";
    let text = format!("{slow}\nBadgers\n");
    app.workspace("docs", &[("main.typ", &text)]).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let jump = |to: &str| format!("{}/jump/{to}", session.path);
    let place =
        |line: usize| json!({ "main": "main.typ", "path": "main.typ", "line": line, "column": 1 });

    let started = Instant::now();
    let main = json!({ "main": "main.typ" });
    let answer = ada.post(&jump("prepare"), main).await;
    answer.expect(StatusCode::NO_CONTENT);
    let preparing = started.elapsed();
    let started = Instant::now();
    let page = ada.post(&jump("page"), place(4)).await.json();
    let click = json!({ "main": "main.typ", "page": 1, "x": page["x"], "y": page["y"] });
    let source = ada.post(&jump("source"), click.clone()).await.json();
    let clicking = started.elapsed();
    assert_eq!(source["line"], 4);
    assert!(
        clicking < preparing / 3,
        "compiling took {preparing:?}, then two jumps {clicking:?}"
    );

    let file = format!("{}/files/main.typ", session.path);
    ada.put(&file, format!("// A comment\n{text}")).await.ok();
    let source = ada.post(&jump("source"), click.clone()).await.json();
    assert_eq!(source["line"], 5);

    // An edit that ends the compiler doesn't keep later ones from working.
    let nested = format!("#{}1{}", "(".repeat(200_000), ")".repeat(200_000));
    ada.put(&file, nested).await.ok();
    let refused = ada.post(&jump("source"), click.clone()).await;
    refused.expect(StatusCode::UNPROCESSABLE_ENTITY);
    ada.put(&file, "Badgers\n").await.ok();
    let source = ada.post(&jump("source"), click).await.json();
    assert_eq!(source["line"], 1);
}

/// Asking for a file that isn't in the document doesn't make later clicks look there.
#[tokio::test]
async fn clicks_only_lead_to_files_of_the_document() {
    let app = App::start().await;
    // Typst has no origin for a page number, so its text is looked for in the files.
    let numbering = r#"numbering: "Bad" + "gers 1", number-align: top + left"#;
    let main = format!(
        "#set page(margin: 20pt, {numbering})
#v(200pt)
Hi
"
    );
    let files = [("main.typ", main.as_str()), ("aside.typ", "Badgers 1\n")];
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    let aside = json!({ "main": "main.typ", "path": "aside.typ", "line": 1, "column": 1 });
    let page = ada.post(&format!("{at}/jump/page"), aside).await.json();
    assert_eq!(page, json!(null));
    let click = json!({ "main": "main.typ", "page": 1, "x": 30.0, "y": 10.0 });
    let source = ada.post(&format!("{at}/jump/source"), click).await.json();
    assert_eq!(source, json!(null));
}

/// Documents stay compiled between clicks, but large ones not all at once.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn documents_kept_for_clicks_hold_limited_memory() {
    let app = App::start().await;
    let large = "#let x = range(8000000)\nBadgers\n";
    let files = ["a.typ", "b.typ", "c.typ", "d.typ"].map(|file| (file, large));
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    let prepare = &format!("{at}/jump/prepare");
    let mut held = Vec::new();
    for (file, _) in files {
        let answer = ada.post(prepare, json!({ "main": file })).await;
        answer.expect(StatusCode::NO_CONTENT);
        // A process that was told to end may take a moment.
        tokio::time::sleep(Duration::from_millis(500)).await;
        held = app.typst_processes();
        assert!(held.iter().sum::<u64>() <= 1024, "they hold {held:?} MiB");
    }
    assert!((1..4).contains(&held.len()), "they hold {held:?} MiB");
}

/// A whole class pressing Edit at once neither fails nor keeps the server
/// from answering anyone else.
#[tokio::test]
async fn a_crowd_pressing_edit_at_once_all_get_in() {
    let app = App::start().await;
    app.workspace("w", &[("main.typ", "hello\n")]).await;
    let ada = app.staff("ada").await;

    let crowd = join_all((0..40).map(|_| ada.post("/api/w/w/sessions", json!({}))));
    let answers = tokio::time::timeout(Duration::from_secs(20), crowd)
        .await
        .expect("the server froze");
    let ids: HashSet<String> = answers
        .into_iter()
        .map(|answer| answer.json()["id"].to_string())
        .collect();
    assert_eq!(ids.len(), 1, "more than one session was started");
    app.anonymous().get("/readyz").await.ok();
}

/// Once a renamed file is deleted, a new file of that name has nothing to do
/// with the old one: discarding it doesn't bring that back.
#[tokio::test]
async fn a_new_file_where_a_renamed_one_was_deleted_is_not_a_rename() {
    let app = App::start().await;
    let remote = app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let start = remote.head().to_string();
    let added_and_deleted = json!([
        { "path": "journal.typ", "kind": "added" },
        { "path": "notes.typ", "kind": "deleted" },
    ]);

    // Deleted on its own, then by going back to before it was there.
    for restored in [false, true] {
        session.rename("notes.typ", "journal.typ").await.ok();
        if restored {
            session
                .post("restore-all", json!({ "commit": start }))
                .await
                .ok();
            session.remove("notes.typ").await.ok();
        } else {
            session.remove("journal.typ").await.ok();
        }
        session.write("journal.typ", "New.\n").await.ok();
        assert_eq!(
            without_ids(&session.view().await["changes"]),
            added_and_deleted
        );

        session
            .post("discard", json!({ "path": "journal.typ" }))
            .await
            .ok();
        assert_eq!(session.files().await, ["lib/style.typ", "main.typ"]);
        session
            .post("discard", json!({ "path": "notes.typ" }))
            .await
            .ok();
    }
}

#[tokio::test]
async fn a_folder_cannot_be_moved_into_itself() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let before = session.files().await;

    for to in ["lib/sub", "lib/sub/deeper"] {
        let refused = session.rename("lib", to).await;
        refused.expect(StatusCode::BAD_REQUEST);
    }
    assert_eq!(session.files().await, before);
    assert_eq!(session.view().await["changes"], json!([]));

    // A name that only starts the same is another folder.
    session.rename("lib", "library").await.ok();
    assert_eq!(
        session.files().await,
        ["library/style.typ", "main.typ", "notes.typ"]
    );
}

#[tokio::test]
async fn a_workspace_goes_by_its_repositorys_name() {
    let app = App::start().await;
    for repo in ["bmt/BMT_2027.docs", "other/bmt_2027.docs"] {
        app.remote(repo, &[("main.typ", "= Docs\n")]);
    }
    app.idp.person("grace", &[ADMINS]);
    let grace = app.sign_in("grace").await;
    let create = async |repo: &str| {
        let body = json!({ "repo": repo });
        grace.post("/api/workspaces", body).await
    };
    create("bmt/BMT_2027.docs")
        .await
        .expect(StatusCode::CREATED);

    let list = grace.get("/api/workspaces").await.json();
    assert_eq!(
        list["workspaces"],
        json!([{ "name": "BMT_2027.docs", "repo": "bmt/BMT_2027.docs" }])
    );
    for address in ["BMT_2027.docs", "bmt_2027.docs"] {
        let opened = grace.get(&format!("/api/w/{address}")).await;
        assert_eq!(
            opened.expect(StatusCode::OK).json()["name"],
            "BMT_2027.docs"
        );
    }

    // Two workspaces can't share an address, so the second is refused.
    create("other/bmt_2027.docs")
        .await
        .expect(StatusCode::CONFLICT);
}

#[tokio::test]
async fn the_pdf_shows_emoji() {
    let app = App::start().await;
    let files = [("main.typ", "🧠 2️⃣🟰\n"), ("plain.typ", "Brain\n")];
    app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = ada.browse("docs").await;
    let pictures = async |main: &str| {
        let path = format!("{at}/pdf?main={main}");
        let pdf = ada.get(&path).await.ok().body;
        pdf.windows(15).filter(|w| w == b"/Subtype /Image").count()
    };
    assert_eq!(pictures("plain.typ").await, 0);
    assert!(pictures("main.typ").await >= 3);
}

#[tokio::test]
async fn the_pdf_uses_fonts_from_the_workspace() {
    let app = App::start().await;
    let source = "#set text(font: \"Handbk Sans Mono\")\nHello\n";
    let remote = app.workspace("docs", &[("main.typ", source)]).await;
    let ada = app.staff("ada").await;
    let pdf = async || {
        let at = ada.browse("docs").await;
        let pdf = ada.get(&format!("{at}/pdf?main=main.typ")).await;
        pdf.ok().body
    };
    let names_font = |pdf: &[u8]| pdf.windows(6).any(|w| w == b"Handbk");
    assert!(!names_font(&pdf().await));

    // A font Typst comes with, under a name it doesn't know.
    let font = typst_assets::fonts()
        .find_map(|font| {
            let wide = |s: &str| s.bytes().flat_map(|b| [0, b]).collect::<Vec<u8>>();
            let renamed = replace(font, b"DejaVu", b"Handbk");
            let renamed = replace(&renamed, &wide("DejaVu"), &wide("Handbk"));
            (renamed != font).then_some(renamed)
        })
        .unwrap();
    remote.push_bytes("Add a font", &[("fonts/handbook.ttf", &font)]);
    assert!(names_font(&pdf().await));
}

fn replace(data: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
    let mut data = data.to_vec();
    for at in 0..data.len() - from.len() {
        if data[at..].starts_with(from) {
            data[at..at + to.len()].copy_from_slice(to);
        }
    }
    data
}

#[tokio::test]
async fn the_files_each_file_uses_are_read_from_its_source() {
    let app = App::start().await;
    let files = [
        (
            "guide.typ",
            "#import \"lib/style.typ\": *\n// #include \"notes.typ\"\n#csv(\"data/rooms.csv\")\n#include \"gone.typ\"\n",
        ),
        (
            "poster.typ",
            "#import \"@local/brand:1.0.0\": *\n#import \"@local/logo:2.0.0\": *\n",
        ),
        ("lib/style.typ", "#import \"/lib/colors.typ\": *\n"),
        ("lib/colors.typ", "#let gold = yellow\n"),
        ("notes.typ", "Read guide.typ first.\n"),
        ("data/rooms.csv", "a,b\n"),
        (
            "packages/brand/typst.toml",
            "[package]\nname = \"brand\"\nversion = \"1.0.0\"\nentrypoint = \"src/lib.typ\"\n",
        ),
        (
            "packages/brand/src/lib.typ",
            "#import \"/lib/colors.typ\": *\n",
        ),
        ("packages/brand/lib/colors.typ", "#let gold = orange\n"),
        (
            "packages/logo/2.0.0/typst.toml",
            "[package]\nname = \"logo\"\nversion = \"2.0.0\"\nentrypoint = \"lib.typ\"\n",
        ),
        ("packages/logo/2.0.0/lib.typ", "#let logo = 1\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    app.idp.person("ada", &[STAFF]);
    let ada = app.sign_in("ada").await;
    let committed = json!({
        "guide.typ": ["data/rooms.csv", "lib/style.typ"],
        "lib/style.typ": ["lib/colors.typ"],
        // From the package when imported as one, from the workspace when opened by path.
        "packages/brand/src/lib.typ": ["lib/colors.typ", "packages/brand/lib/colors.typ"],
        "poster.typ": [
            "packages/brand/src/lib.typ",
            "packages/brand/typst.toml",
            "packages/logo/2.0.0/lib.typ",
            "packages/logo/2.0.0/typst.toml",
        ],
    });
    let at = format!("/api/w/docs/history/{}", remote.head());
    assert_eq!(ada.get(&format!("{at}/uses")).await.json(), committed);

    // A session's are read as it is now.
    let session = ada.start_session("docs").await;
    session
        .write("notes.typ", "#include \"guide.typ\"\n")
        .await
        .ok();
    let uses = ada.get(&format!("{}/uses", session.path)).await.json();
    assert_eq!(uses["notes.typ"], json!(["guide.typ"]));
}

/// Reading what files use only parses them, which can overflow the stack as compiling can.
#[tokio::test]
async fn no_text_stops_the_server() {
    let app = App::start().await;
    let guide = "#include \"notes.typ\"\n";
    let deep = |open: &str, close: &str| open.repeat(200_000) + &close.repeat(200_000);
    let parens = format!("#{}1{}", "(".repeat(200_000), ")".repeat(200_000));
    let lists: String = (0..3000).map(|n| " ".repeat(n) + "- a\n").collect();
    let manifest = format!("package = {}", deep("[", "]"));
    let files = [
        ("a.typ", parens.as_str()),
        ("b.typ", &deep("#[", "]")),
        ("c.typ", &format!("#{}1", "-".repeat(200_000))),
        ("d.typ", &format!("$ {} $", deep("(", ")"))),
        ("e.typ", &lists),
        ("guide.typ", guide),
        ("notes.typ", "Badger"),
        ("packages/logo/typst.toml", &manifest),
        ("poster.typ", "#import \"@local/logo:1.0.0\": *\n"),
    ];
    let remote = app.workspace("docs", &files).await;
    let ada = app.staff("ada").await;
    let at = format!("/api/w/docs/history/{}", remote.head());
    let used = json!({
        "guide.typ": ["notes.typ"],
        "poster.typ": ["packages/logo/typst.toml"],
    });
    assert_eq!(ada.get(&format!("{at}/uses")).await.json(), used);

    let session = ada.start_session("docs").await;
    session.write("notes.typ", parens.as_str()).await.ok();
    let uses = ada.get(&format!("{}/uses", session.path)).await.json();
    assert_eq!(uses, used);
    let body = json!({ "files": session.ids(&["notes.typ"]).await });
    let checked = session.post("check", body).await.json();
    let broken = checked["broken"].as_array().unwrap();
    let broken: Vec<_> = broken.iter().map(|b| &b["path"]).collect();
    assert_eq!(broken, ["guide.typ", "notes.typ"]);
}

/// Nothing in the files on the default branch says that another one is there now.
#[tokio::test]
async fn a_committed_rename_onto_a_file_with_the_same_text_leaves_no_change() {
    let app = App::start().await;
    app.workspace("docs", &[("a.typ", "Same.\n"), ("b.typ", "Same.\n")])
        .await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    session.remove("b.typ").await.ok();
    session.rename("a.typ", "b.typ").await.ok();
    session.commit("Keep one").await.ok();
    assert_eq!(session.files().await, ["b.typ"]);
    assert_eq!(session.view().await["changes"], json!([]));
}
