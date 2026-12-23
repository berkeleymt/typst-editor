-- The default branch's commit that a settled conflict was with: the session's
-- side is recorded on top of it. It replaces the version the session's edits
-- started from, which that commit was looked up by. `main_path` is what the file
-- is called there. NULL if settled before this, or if main had deleted it.
ALTER TABLE settled_conflicts
    ADD COLUMN main_commit git_id,
    ADD COLUMN main_path text,
    DROP COLUMN base_version;
