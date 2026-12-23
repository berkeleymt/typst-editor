-- A live document is known by its id, and its path is what the file is called
-- now. While it has no updates it reads the same as its file in the session's
-- open commit, apart from line endings (`convert` made that so).
ALTER TABLE live_doc_updates RENAME TO document_updates;
ALTER TABLE document_updates RENAME COLUMN doc_id TO document_id;
ALTER TABLE document_updates
    DROP CONSTRAINT live_doc_updates_doc_id_fkey,
    DROP COLUMN created_at;
ALTER INDEX live_doc_updates_doc RENAME TO document_updates_document;

ALTER TABLE live_docs RENAME TO documents;
ALTER TABLE documents RENAME COLUMN doc_id TO id;
-- One that nobody opens for long is deleted.
ALTER TABLE documents RENAME COLUMN updated_at TO opened_at;
ALTER TABLE documents
    DROP CONSTRAINT live_docs_pkey,
    DROP CONSTRAINT live_docs_doc_id_key,
    ALTER COLUMN id SET DEFAULT gen_random_uuid(),
    ADD PRIMARY KEY (id),
    -- Checked at the end, so that two files can swap names.
    ADD UNIQUE (session_id, path) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE document_updates
    ADD FOREIGN KEY (document_id) REFERENCES documents ON DELETE CASCADE;
