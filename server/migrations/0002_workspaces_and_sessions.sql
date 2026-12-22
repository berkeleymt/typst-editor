CREATE TABLE workspaces (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Used in URLs.
    slug                   text NOT NULL UNIQUE,
    name                   text NOT NULL,
    -- `owner/name` on GitHub.
    repo                   text NOT NULL UNIQUE,
    default_branch         text NOT NULL DEFAULT 'main',
    -- The GitHub App installation the server pushes as.
    github_installation_id bigint,
    created_by             text REFERENCES users (id) ON DELETE SET NULL,
    created_at             timestamptz NOT NULL DEFAULT now()
);

-- Who can do what in a workspace. The only thing the permission check reads.
CREATE TABLE workspace_roles (
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    subject_type text NOT NULL CHECK (subject_type IN ('group', 'user')),
    -- A name from the `groups` claim, or a user id.
    subject      text NOT NULL,
    role         text NOT NULL CHECK (role IN ('view', 'edit', 'admin')),
    PRIMARY KEY (workspace_id, subject_type, subject)
);

-- A collaboration session on a workspace. Several can be open at once.
CREATE TABLE edit_sessions (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id     uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    -- Shown in the session list; the default commit message.
    title            text NOT NULL,
    -- The default-branch commit it started from; moves forward after each commit.
    base_commit      text NOT NULL,
    -- Hidden ref holding autosaves: refs/editor/sessions/<id>.
    branch           text NOT NULL,
    status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_by       text REFERENCES users (id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    last_activity_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX edit_sessions_workspace ON edit_sessions (workspace_id, status);

-- Everyone who typed in a session, for Co-authored-by trailers.
CREATE TABLE session_contributors (
    session_id    uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    first_edit_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, user_id)
);

-- One row per text file being edited live in a session.
CREATE TABLE live_docs (
    session_id uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path       text NOT NULL,
    -- Changes whenever the document is started afresh from git, so a browser
    -- never merges its saved copy of an older document into a newer one.
    doc_id     uuid NOT NULL,
    -- Compacted Yjs state.
    snapshot   bytea NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, path)
);

-- Yjs updates since the last snapshot, so a restart loses nothing.
CREATE TABLE live_doc_updates (
    id         bigserial PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES edit_sessions (id) ON DELETE CASCADE,
    path       text NOT NULL,
    update     bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX live_doc_updates_doc ON live_doc_updates (session_id, path, id);
