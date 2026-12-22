CREATE TABLE users (
    -- The OIDC `sub` from id.berkeley.mt.
    id           text PRIMARY KEY,
    name         text NOT NULL,
    email        text,
    avatar_url   text,
    -- The `groups` claim, refreshed on login and on token refresh.
    groups       jsonb NOT NULL DEFAULT '[]',
    -- From the latest sign-in, encrypted. Kept per person, not per browser:
    -- the issuer keeps one refresh token per person, so a sign-in on a second
    -- device replaces the first device's.
    refresh_token bytea,
    -- When name and groups were last rechecked with the issuer.
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_sessions (
    -- SHA-256 of the cookie token, so a database leak does not leak logins.
    id            text PRIMARY KEY,
    user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    -- AES-256-GCM sealed; lets groups stay current without a new login.
    expires_at    timestamptz NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_sessions_user_id ON auth_sessions (user_id);
CREATE INDEX auth_sessions_expires_at ON auth_sessions (expires_at);
