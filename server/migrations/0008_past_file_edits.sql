-- Edits whose changes left the session (committed or discarded): no longer
-- credited, but still news to someone who opened an old version before them.
CREATE TABLE past_file_edits (
    session_id   uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path         text NOT NULL,
    user_id      text NOT NULL REFERENCES users (id),
    last_edit_at timestamptz NOT NULL,
    PRIMARY KEY (session_id, path, user_id)
);
