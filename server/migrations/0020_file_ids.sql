-- Every file of an open commit has an id, which the commit itself keeps (`convert`
-- made those), and what is about a file has that instead of a path.
UPDATE edit_sessions s SET open_commit = c.open_commit
FROM converted_open_commits c WHERE c.session_id = s.id;

-- A document has the id of its file. One of a file that is gone goes, but not
-- those of a session that couldn't be converted.
DELETE FROM documents d USING converted_open_commits c
WHERE c.session_id = d.session_id
  AND NOT EXISTS (
        SELECT FROM converted_files f WHERE f.session_id = d.session_id AND f.file_id = d.id);
ALTER TABLE documents
    DROP COLUMN path,
    DROP COLUMN opened_at,
    ALTER COLUMN id DROP DEFAULT;

ALTER TABLE open_commit_authors RENAME TO authors_by_path;
ALTER INDEX open_commit_authors_pkey RENAME TO authors_by_path_pkey;
-- Who changed each file that the open commit changes.
CREATE TABLE open_commit_authors (
    session_id uuid NOT NULL REFERENCES edit_sessions ON DELETE CASCADE,
    file_id    uuid NOT NULL,
    user_id    text NOT NULL REFERENCES users,
    PRIMARY KEY (session_id, file_id, user_id)
);
INSERT INTO open_commit_authors
SELECT DISTINCT a.session_id, f.file_id, a.user_id
FROM authors_by_path a JOIN converted_files f USING (session_id, path);
DROP TABLE authors_by_path;
DROP TABLE converted_files, converted_open_commits;
