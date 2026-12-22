-- An update belongs to a live document, wherever that document is now. It used
-- to hold the document's path too, which every rename had to change in both.
ALTER TABLE live_docs ADD UNIQUE (doc_id);
ALTER TABLE live_doc_updates ADD COLUMN doc_id uuid;
UPDATE live_doc_updates u SET doc_id = d.doc_id
FROM live_docs d WHERE d.session_id = u.session_id AND d.path = u.path;
-- Updates without their document can't be read.
DELETE FROM live_doc_updates WHERE doc_id IS NULL;
ALTER TABLE live_doc_updates
    ALTER COLUMN doc_id SET NOT NULL,
    ADD FOREIGN KEY (doc_id) REFERENCES live_docs (doc_id) ON DELETE CASCADE,
    DROP COLUMN session_id,
    DROP COLUMN path;
CREATE INDEX live_doc_updates_doc ON live_doc_updates (doc_id, id);
