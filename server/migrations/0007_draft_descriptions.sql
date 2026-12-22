-- Whether a language model may be sent this workspace's changes to draft
-- commit descriptions from.
ALTER TABLE workspaces ADD COLUMN draft_descriptions boolean NOT NULL DEFAULT true;
