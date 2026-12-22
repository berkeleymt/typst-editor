-- Who last edited each file of a session, and when, as of the last autosave.
CREATE TABLE file_edits (
    session_id   uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path         text NOT NULL,
    user_id      text NOT NULL REFERENCES users (id),
    last_edit_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, path, user_id)
);

-- A file's content from just before something replaced all of it (restoring
-- an older version), kept so nobody's text disappears for good.
CREATE TABLE saved_versions (
    id          uuid PRIMARY KEY,
    session_id  uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path        text NOT NULL,
    content     bytea NOT NULL,
    -- Whose action replaced it.
    replaced_by text NOT NULL REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX saved_versions_file ON saved_versions (session_id, path, created_at DESC);
