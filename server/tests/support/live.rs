//! A browser tab as most tests use it: the files it has open go by their paths.

use std::ops::{Deref, DerefMut};

use anyhow::Result;
use tokio::time::Instant;
use uuid::Uuid;
use yrs::{Text, Transact};

use super::{
    Person, SOON,
    browser::{Browser, Document},
};

pub struct Live {
    browser: Browser,
    /// The documents it has open, with the paths they were opened at.
    opened: Vec<(String, Uuid)>,
}

/// What a tab holds of a file while it has no connection.
pub type Held = (Uuid, Document);

impl Deref for Live {
    type Target = Browser;

    fn deref(&self) -> &Browser {
        &self.browser
    }
}

impl DerefMut for Live {
    fn deref_mut(&mut self) -> &mut Browser {
        &mut self.browser
    }
}

impl Live {
    pub async fn connect(person: &Person, session_path: &str) -> Result<Self> {
        Self::connect_from(person, session_path, person.app_url()).await
    }

    /// Connects claiming to be a page on `origin`.
    pub async fn connect_from(person: &Person, session_path: &str, origin: &str) -> Result<Self> {
        let mut browser = Browser::new(person, session_path);
        browser.connect_from(origin).await?;
        let opened = Vec::new();
        Ok(Self { browser, opened })
    }

    /// Opens a file and waits for the server's copy of it.
    pub async fn open(&mut self, path: &str) -> String {
        let id = self.browser.open(path).await.expect("a text file");
        self.opened.push((path.to_owned(), id));
        self.text(path)
    }

    /// Connects again with what a tab held of the file it had open at `path`.
    pub async fn reopen(&mut self, path: &str, (id, document): Held) {
        self.browser.open.insert(id, document);
        self.opened.push((path.to_owned(), id));
        self.browser.connect().await.unwrap();
    }

    /// The document open at `path`: the one that is there now, or else was when it was opened.
    pub fn id(&self, path: &str) -> Uuid {
        let is_open = |id: &&Uuid| self.browser.open.contains_key(id);
        let here = self.files.iter().filter(|(_, at)| *at == path);
        let opened = self.opened.iter().rev().filter(|(at, _)| at == path);
        let mut ids = here.map(|(id, _)| id).chain(opened.map(|(_, id)| id));
        *ids.find(is_open).expect("an open file")
    }

    /// Whether the server lists a document at `path`.
    pub fn lists(&self, path: &str) -> bool {
        self.files.values().any(|at| at == path)
    }

    /// What the server said the file at `path` was renamed to.
    pub fn moved_to(&self, path: &str) -> Option<&str> {
        let renames = self.moved.iter().rev();
        let mut to = renames.filter(|(from, _)| from == path);
        to.next().map(|(_, to)| to.as_str())
    }

    /// Edits to the file that the server hasn't said it stored.
    pub fn unsent(&self, path: &str) -> u64 {
        self.browser.open[&self.id(path)].unsent
    }

    /// A cursor just after the first `needle` in the file, held the way the
    /// editor holds one: relative to the text around it.
    pub fn cursor_after(&self, path: &str, needle: &str) -> yrs::StickyIndex {
        let at = self.text(path).find(needle).expect("the text is there") + needle.len();
        let doc = &self.browser.open[&self.id(path)].doc;
        let text = doc.get_or_insert_text("content");
        yrs::IndexedSequence::sticky_index(
            &text,
            &doc.transact_mut(),
            at as u32,
            yrs::Assoc::Before,
        )
        .expect("a position in the text")
    }

    /// Where that cursor is now.
    pub fn resolve(&self, path: &str, cursor: &yrs::StickyIndex) -> u32 {
        let doc = &self.browser.open[&self.id(path)].doc;
        cursor
            .get_offset(&doc.transact())
            .expect("the cursor's text still exists")
            .index
    }

    /// Hands over what this tab holds of a file, for connecting again with it.
    pub fn take(&mut self, path: &str) -> Held {
        let id = self.id(path);
        (id, self.browser.open.remove(&id).expect("an open file"))
    }

    /// Loses the connection and edits the file while offline.
    pub fn leave_and_edit(
        mut self,
        path: &str,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) -> Held {
        self.edit_unsent(path, edit);
        self.take(path)
    }

    pub fn text(&self, path: &str) -> String {
        self.browser.text(self.id(path))
    }

    pub async fn insert(&mut self, path: &str, at: u32, text: &str) {
        let id = self.id(path);
        self.edit(id, |t, txn| t.insert(txn, at, text)).await;
    }

    pub async fn remove(&mut self, path: &str, at: u32, len: u32) {
        let id = self.id(path);
        self.edit(id, |t, txn| t.remove_range(txn, at, len)).await;
    }

    /// Types at the end of the file.
    pub async fn append(&mut self, path: &str, text: &str) {
        let id = self.id(path);
        self.browser.append(id, text).await;
    }

    /// Edits the file without telling the server, as when offline.
    pub fn edit_unsent(
        &mut self,
        path: &str,
        edit: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut),
    ) {
        let id = self.id(path);
        self.browser.edit_unsent(id, edit);
    }

    pub async fn send_cursor(&mut self, path: &str, update: &[u8]) {
        let id = self.id(path);
        self.browser.send_cursor(id, update).await;
    }

    /// Waits until this browser's copy of `path` reads `expected`.
    #[track_caller]
    pub fn shows<'a>(
        &'a mut self,
        path: &'a str,
        expected: &'a str,
    ) -> impl Future<Output = ()> + 'a {
        let caller = std::panic::Location::caller();
        async move {
            let reached = self.until(|live| live.text(path) == expected).await;
            assert!(
                reached,
                "{caller}: {path} never read {expected:?}; it reads {:?}",
                self.text(path)
            );
        }
    }

    /// Handles what the server sends until `done` holds; false if it never does.
    pub async fn until(&mut self, done: impl Fn(&Self) -> bool) -> bool {
        let deadline = Instant::now() + SOON;
        while !done(self) {
            if !self.step(deadline).await {
                return false;
            }
        }
        true
    }

    /// Drops the connection without a goodbye, as a lost network does.
    pub fn vanish(self) {}
}
