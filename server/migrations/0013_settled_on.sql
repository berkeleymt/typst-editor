-- The default branch's commit that a settled conflict was with: the session's
-- side is recorded on top of it. It replaces the version the session's edits
-- started from, which that commit was looked up by. NULL if settled before this.
ALTER TABLE settled_conflicts
    ADD COLUMN main_commit git_id,
    DROP COLUMN base_version;
