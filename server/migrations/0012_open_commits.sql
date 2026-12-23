-- A session's uncommitted changes are one git commit that is still open. It
-- replaces the ref the changes were on and the commit they were counted
-- against, which had to agree.
CREATE DOMAIN git_id AS text CHECK (VALUE ~ '^[0-9a-f]{40}$');

-- SQL can't make commits, so the server does right before this runs
-- (`db::convert`). `converted_sessions` is its temporary table: every session
-- that was open, and a new one with no changes for each workspace that has only
-- closed ones with saved versions.
ALTER TABLE edit_sessions
    ADD COLUMN open_commit git_id,
    DROP COLUMN base_commit,
    DROP COLUMN branch;
UPDATE edit_sessions s SET open_commit = c.open_commit
FROM converted_sessions c WHERE c.session_id = s.id;
INSERT INTO edit_sessions (id, workspace_id, title, created_by, open_commit)
SELECT c.session_id, c.workspace_id, last.title, last.created_by, c.open_commit
FROM converted_sessions c
CROSS JOIN LATERAL (
    SELECT s.title, s.created_by FROM edit_sessions s
    WHERE s.workspace_id = c.workspace_id
    ORDER BY s.last_activity_at DESC LIMIT 1
) last
WHERE NOT EXISTS (SELECT 1 FROM edit_sessions s WHERE s.id = c.session_id);

-- A session never ends any more. What closed ones left behind is the saved
-- versions, which move to the workspace's session that was used last.
UPDATE saved_versions v SET session_id = (
    SELECT s.id FROM edit_sessions s
    WHERE s.workspace_id = closed.workspace_id AND s.status = 'open'
    ORDER BY s.last_activity_at DESC, s.id LIMIT 1
)
FROM edit_sessions closed
WHERE closed.id = v.session_id AND closed.status = 'closed';
DELETE FROM edit_sessions WHERE status = 'closed';

ALTER TABLE edit_sessions
    ALTER COLUMN open_commit SET NOT NULL,
    DROP COLUMN status;
CREATE INDEX edit_sessions_workspace ON edit_sessions (workspace_id);
