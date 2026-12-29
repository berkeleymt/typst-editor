-- When each person last changed the file, for committing it once everyone is done with it.
ALTER TABLE open_commit_authors ADD COLUMN edited_at timestamptz NOT NULL DEFAULT now();
