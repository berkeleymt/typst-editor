-- Co-authors of a commit are the people who edited the files it takes
-- (file_edits), not everyone who typed anywhere in the session.
DROP TABLE session_contributors;

-- Who had edited the session's side when a conflict was first settled:
-- whoever writes the merged text afterwards didn't write that side.
ALTER TABLE settled_conflicts ADD COLUMN edited_by text[] NOT NULL DEFAULT '{}';
UPDATE settled_conflicts s SET edited_by = ARRAY(
    SELECT u.name FROM file_edits e JOIN users u ON u.id = e.user_id
    WHERE e.session_id = s.session_id AND e.path = s.path
    ORDER BY e.last_edit_at DESC
);
