-- Who changed each path that a change in the open commit names. A moved file is
-- named by both its paths.
ALTER TABLE file_edits RENAME TO open_commit_authors;
ALTER INDEX file_edits_pkey RENAME TO open_commit_authors_pkey;
ALTER TABLE open_commit_authors DROP COLUMN last_edit_at;
