//! Files that someone isn't done with though nobody edits them, so that they
//! aren't committed by themselves.

use std::{
    collections::{BTreeSet, HashMap},
    sync::Mutex,
    time::Duration,
};

use tokio::time::Instant;
use uuid::Uuid;

use super::ConnId;

struct Kept {
    session: Uuid,
    files: BTreeSet<Uuid>,
    /// Set once the browser is gone.
    until: Option<Instant>,
}

/// What each browser keeps.
#[derive(Default)]
pub struct Keeping(Mutex<HashMap<ConnId, Kept>>);

impl Keeping {
    pub fn keep(&self, session: Uuid, conn: ConnId, files: BTreeSet<Uuid>) {
        let mut all = self.0.lock().unwrap();
        if files.is_empty() {
            all.remove(&conn);
            return;
        }
        let kept = Kept {
            session,
            files,
            until: None,
        };
        all.insert(conn, kept);
    }

    /// The browser is gone, but may only have lost its connection: it has `time` to come back.
    pub fn leave(&self, conn: ConnId, time: Duration) {
        if let Some(kept) = self.0.lock().unwrap().get_mut(&conn) {
            kept.until = Some(Instant::now() + time);
        }
    }

    pub fn files(&self, session: Uuid) -> BTreeSet<Uuid> {
        let mut all = self.0.lock().unwrap();
        let now = Instant::now();
        all.retain(|_, kept| kept.until.is_none_or(|until| until > now));
        let kept = all.values().filter(|kept| kept.session == session);
        kept.flat_map(|kept| kept.files.iter().copied()).collect()
    }
}
