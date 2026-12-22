-- The git file mode of the session's version before settling, so that a link
-- or an executable file is recorded as one. The default is a plain file.
ALTER TABLE settled_conflicts ADD COLUMN ours_mode integer NOT NULL DEFAULT 33188;
