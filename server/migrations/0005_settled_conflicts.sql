-- Conflicts settled in a session and not yet committed. When the file is
-- committed, the session's side as it was before anyone settled it becomes a
-- commit of its own, merged with the default branch.
CREATE TABLE settled_conflicts (
    session_id   uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path         text NOT NULL,
    -- The session's version before settling; NULL if the session had deleted the file.
    ours         bytea,
    -- Identifies the version the session's edits started from; NULL if the file didn't exist.
    base_version text,
    settled_by   text NOT NULL REFERENCES users (id),
    settled_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, path)
);
