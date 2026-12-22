-- A workspace goes by its repository's name, also in URLs. Like on GitHub,
-- names that differ only in case are the same.
ALTER TABLE workspaces DROP COLUMN slug, DROP COLUMN name;
ALTER TABLE workspaces
    ADD COLUMN name text NOT NULL GENERATED ALWAYS AS (split_part(repo, '/', 2)) STORED;
CREATE UNIQUE INDEX workspaces_name ON workspaces (lower(name));
