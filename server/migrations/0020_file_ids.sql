-- Every file of an open commit has an id, which the commit itself keeps, and what
-- is about a file has that instead of a path. What had a path is set aside here
-- until `convert` has made the ids of its session, which it tries at each start.
CREATE TABLE sessions_without_ids (
    session_id uuid PRIMARY KEY REFERENCES edit_sessions ON DELETE CASCADE
);
INSERT INTO sessions_without_ids SELECT id FROM edit_sessions;

CREATE TABLE document_paths (
    document_id uuid PRIMARY KEY REFERENCES documents ON DELETE CASCADE,
    session_id  uuid NOT NULL REFERENCES sessions_without_ids ON DELETE CASCADE,
    path        text NOT NULL
);
INSERT INTO document_paths SELECT id, session_id, path FROM documents;

-- A document has the id of its file.
ALTER TABLE documents
    DROP COLUMN path,
    DROP COLUMN opened_at,
    ALTER COLUMN id DROP DEFAULT;

ALTER TABLE open_commit_authors RENAME TO author_paths;
ALTER INDEX open_commit_authors_pkey RENAME TO author_paths_pkey;
ALTER TABLE author_paths
    ADD FOREIGN KEY (session_id) REFERENCES sessions_without_ids ON DELETE CASCADE;
-- Who changed each file that the open commit changes.
CREATE TABLE open_commit_authors (
    session_id uuid NOT NULL REFERENCES edit_sessions ON DELETE CASCADE,
    file_id    uuid NOT NULL,
    user_id    text NOT NULL REFERENCES users,
    PRIMARY KEY (session_id, file_id, user_id)
);
