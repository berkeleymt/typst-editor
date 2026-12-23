//! Browser tabs that lose their connection, and what they typed.

mod support;

use reqwest::StatusCode;
use support::{App, browser::Browser, live::awareness};
use yrs::Text;

const FILES: &[(&str, &str)] = &[("main.typ", "Start.\n"), ("notes/a.typ", "A\n")];

#[tokio::test]
async fn typing_and_deleting_while_disconnected_reaches_everyone_after_a_restart() {
    let mut app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let graces = grace.session("docs", &session.id);
    let mut a = Browser::start(&ada, &session, "ada").await;
    let mut g = Browser::start(&grace, &graces, "grace").await;
    let main = a.open("main.typ").await.unwrap();
    assert_eq!(g.open("main.typ").await, Some(main));
    a.append(main, "Ada. ").await;
    a.all_stored().await;
    g.shows(main, "Start.\nAda. ").await;

    g.disconnect();
    g.append(main, "Grace.").await;
    // Only deleting: a version doesn't tell, so the count has to.
    a.disconnect();
    a.edit(main, |t, txn| t.remove_range(txn, 0, 7)).await;
    app.restart().await;
    a.connect().await.unwrap();
    a.all_stored().await;
    g.connect().await.unwrap();
    g.all_stored().await;
    a.shows(main, "Ada. Grace.").await;
    g.shows(main, "Ada. Grace.").await;
    session.saved("main.typ", "Ada. Grace.").await;
}

/// The server has it, but the browser never hears so: it sends it again.
#[tokio::test]
async fn an_edit_whose_confirmation_got_lost_is_there_once() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = Browser::start(&ada, &session, "ada").await;
    let main = a.open("main.typ").await.unwrap();
    a.append(main, "Once.").await;
    session.saved("main.typ", "Start.\nOnce.").await;
    a.disconnect();
    assert_eq!(a.open[&main].unsent, 1);
    a.connect().await.unwrap();
    a.all_stored().await;
    assert_eq!(session.read("main.typ").await.ok().text(), "Start.\nOnce.");
}

#[tokio::test]
async fn an_edit_that_can_not_be_stored_is_not_confirmed_and_is_sent_again() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = Browser::start(&ada, &session, "ada").await;
    let main = a.open("main.typ").await.unwrap();
    app.refuse_edits().await;
    a.append(main, "Kept.").await;
    assert!(a.cut_off().await);
    assert_eq!(a.open[&main].unsent, 1);
    app.accept_edits().await;
    a.connect().await.unwrap();
    a.all_stored().await;
    session.saved("main.typ", "Start.\nKept.").await;
}

/// While Ada is disconnected two files swap names, and one of them is deleted
/// and made again. What she typed goes where she typed it, or nowhere.
#[tokio::test]
async fn edits_follow_their_document_and_never_land_in_another() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = Browser::start(&ada, &session, "ada").await;
    let main = a.open("main.typ").await.unwrap();
    let note = a.open("notes/a.typ").await.unwrap();
    a.disconnect();
    a.append(main, "In main.").await;
    a.append(note, "In the note.").await;

    session.rename("main.typ", "tmp.typ").await.ok();
    session.rename("notes/a.typ", "main.typ").await.ok();
    session.rename("tmp.typ", "notes/a.typ").await.ok();
    session.remove("main.typ").await.ok();
    session.write("main.typ", "New.\n").await.ok();

    a.connect().await.unwrap();
    assert_eq!(a.files[&main], "notes/a.typ");
    assert!(!a.files.contains_key(&note));
    assert!(a.until(|a| a.open[&main].unsent == 0).await);
    session.saved("notes/a.typ", "Start.\nIn main.").await;
    assert_eq!(session.read("main.typ").await.ok().text(), "New.\n");
    // Hers to copy: nothing says it was stored.
    assert_eq!(a.open[&note].unsent, 1);
    let again = a.open("main.typ").await.unwrap();
    assert_ne!(again, note);
    assert_eq!(a.text(again), "New.\n");
}

#[tokio::test]
async fn the_list_of_files_says_what_was_moved_and_deleted() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    let mut a = Browser::start(&ada, &session, "ada").await;
    assert_eq!(a.open("missing.typ").await, None);
    let main = a.open("main.typ").await.unwrap();
    session.rename("main.typ", "book.typ").await.ok();
    assert!(
        a.until(|a| a.files.get(&main).is_some_and(|path| path == "book.typ"))
            .await
    );
    assert_eq!(a.moved, [("main.typ".to_owned(), "book.typ".to_owned())]);
    // Still the same document, with no need to open it again.
    a.append(main, "More.").await;
    a.all_stored().await;
    // Nobody has this one open, so only its name can say where it went.
    session.rename("notes/a.typ", "b.typ").await.ok();
    assert!(a.until(|a| a.moved.len() == 2).await);
    session.remove("book.typ").await.ok();
    assert!(a.until(|a| !a.files.contains_key(&main)).await);
}

/// The page goes away before the websocket has sent what was typed last.
#[tokio::test]
async fn what_a_page_sends_as_it_goes_away_is_stored_once_and_as_that_person() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let mut a = Browser::start(&ada, &session, "ada").await;
    let mut g = Browser::start(&grace, &grace.session("docs", &session.id), "grace").await;
    let main = a.open("main.typ").await.unwrap();
    let note = a.open("notes/a.typ").await.unwrap();
    g.open("main.typ").await.unwrap();
    // This one arrives over the websocket too.
    a.append(main, "Both ways. ").await;
    g.shows(main, "Start.\nBoth ways. ").await;
    a.disconnect();
    a.append(main, "Last.").await;
    a.append(note, "Also.").await;

    // Someone else signed in in another tab.
    assert_eq!(a.leave_page(&grace).await, StatusCode::FORBIDDEN);
    assert_eq!(a.leave_page(&ada).await, StatusCode::NO_CONTENT);
    g.shows(main, "Start.\nBoth ways. Last.").await;
    session.saved("main.typ", "Start.\nBoth ways. Last.").await;
    session.saved("notes/a.typ", "A\nAlso.").await;
}

#[tokio::test]
async fn someone_who_may_only_view_changes_nothing() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let session = ada.start_session("docs").await;
    app.idp.person("eve", &[]);
    app.set_role("docs", "user", "eve", "view").await;
    let eve = app.sign_in("eve").await;
    let mut e = Browser::start(&eve, &eve.session("docs", &session.id), "eve").await;
    let main = e.open("main.typ").await.unwrap();
    e.append(main, "Mine.").await;
    e.open("notes/a.typ").await.unwrap();
    assert_eq!(e.open[&main].unsent, 1);
    assert_eq!(e.leave_page(&eve).await, StatusCode::FORBIDDEN);
    assert_eq!(session.read("main.typ").await.ok().text(), "Start.\n");
}

/// Tabs from before the update go on working beside new ones.
#[tokio::test]
async fn old_and_new_tabs_edit_together_and_see_each_others_cursors() {
    let app = App::start().await;
    app.workspace("docs", FILES).await;
    let ada = app.staff("ada").await;
    let grace = app.staff("grace").await;
    let session = ada.start_session("docs").await;
    let mut old = grace.session("docs", &session.id).live().await;
    let mut new = Browser::start(&ada, &session, "ada").await;
    old.open("main.typ").await;
    let main = new.open("main.typ").await.unwrap();
    old.append("main.typ", "Old. ").await;
    new.shows(main, "Start.\nOld. ").await;
    new.append(main, "New.").await;
    old.shows("main.typ", "Start.\nOld. New.").await;
    old.send_awareness("main.typ", &awareness(7, 1, "{}")).await;
    assert!(new.until(|b| b.cursors.len() == 1).await);
    new.send_cursor(main, &awareness(8, 1, "{}")).await;
    assert!(old.until(|o| o.awareness.len() == 1).await);

    session.rename("main.typ", "book.typ").await.ok();
    assert!(old.until(|o| o.moved.contains_key("main.typ")).await);
    new.append(main, " Still.").await;
    new.all_stored().await;
    assert_eq!(old.open("book.typ").await, "Start.\nOld. New. Still.");
}
