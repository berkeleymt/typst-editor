-- Renames made in a session, so a renamed file is shown and handled as one
-- change instead of a deleted file and an added one. A row only counts while
-- git agrees: `from_path` is gone from the session and `to_path` is new in it.
CREATE TABLE session_renames (
    session_id uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    from_path  text NOT NULL,
    to_path    text NOT NULL,
    PRIMARY KEY (session_id, to_path)
);
