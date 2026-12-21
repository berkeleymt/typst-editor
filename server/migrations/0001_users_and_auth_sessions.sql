CREATE TABLE users (
    -- The OIDC `sub` from id.berkeley.mt.
    id           text PRIMARY KEY,
    name         text NOT NULL,
    email        text,
    avatar_url   text,
    -- The `groups` claim, refreshed on login and on token refresh.
    groups       jsonb NOT NULL DEFAULT '[]',
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_sessions (
    -- SHA-256 of the cookie token, so a database leak does not leak logins.
    id            text PRIMARY KEY,
    user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    -- AES-256-GCM sealed; lets groups stay current without a new login.
    refresh_token bytea,
    refreshed_at  timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_sessions_user_id ON auth_sessions (user_id);
CREATE INDEX auth_sessions_expires_at ON auth_sessions (expires_at);
