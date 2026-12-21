# typst-editor

A git-backed Typst editor for BMT: a thin UI over a git repository, with live
co-editing, automatic sync with GitHub, and history. Sign-in goes through
id.berkeley.mt.

Status: skeleton. Sign-in works; workspaces, editing and preview come next.

## Layout

- `server/`: one Rust crate (axum, sqlx with Postgres).
  - `api`: HTTP routes, thin.
  - `auth`: OIDC login against id.berkeley.mt, cookie sessions, the `CurrentUser` extractor.
  - `db`: queries and migrations (`server/migrations`, run at startup).
- `web/`: React with TanStack Router and Query, Tailwind and shadcn/ui, built with Vite.
- `Dockerfile`: one image; the server also serves the built web app.

## Development

Needs Rust, Node 22 with pnpm, and Docker.

```sh
cp .env.example .env
docker compose up -d                                  # Postgres and a local Dex
(cd server && set -a && . ../.env && set +a && cargo run)   # API on :3000
(cd web && pnpm install && pnpm dev)                  # app on :5173, proxies /api and /auth
```

Open http://localhost:5173. The local Dex (`dev/dex.yaml`) stands in for
id.berkeley.mt and signs everyone in as the same mock person, so no Discord
app or secret is needed.

Checks, as CI runs them:

```sh
(cd server && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
(cd web && pnpm lint && pnpm build)
```

## Configuration

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string |
| `PUBLIC_URL` | Where browsers reach the app; the OIDC redirect is `$PUBLIC_URL/auth/callback` |
| `OIDC_ISSUER` | Defaults to `https://id.berkeley.mt` |
| `OIDC_CLIENT_ID` | Defaults to `typst` |
| `OIDC_CLIENT_SECRET` | The client's secret at the issuer |
| `SECRET_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`); encrypts stored refresh tokens |
| `BIND` | Defaults to `[::]:3000` |
| `STATIC_DIR` | The built web app to serve; set in the image, unset in development |
