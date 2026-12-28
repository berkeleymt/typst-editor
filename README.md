# typst-editor

A git-backed Typst editor for BMT: a thin UI over a git repository, with live
co-editing, automatic sync with GitHub, and history. Sign-in goes through
id.berkeley.mt.

Status: early. You can sign in, add a workspace for a repository, edit its
files together live in a session with a live preview, export a PDF, commit
to the default branch, follow pushes made elsewhere, and see a file's history.

## Layout

- `server/`: one Rust crate (axum, sqlx with Postgres).
  - `api`: HTTP routes, thin.
  - `auth`: OIDC login against id.berkeley.mt, cookie sessions, and the one
    permission check (`auth::perms`): a `Workspace` only comes out of the
    `Access` guard, so a route can't reach one without being checked.
  - `db`: queries and migrations (`server/migrations`, run at startup).
  - `collab`: one task per session owning its Yjs documents (yrs); edits are
    logged to Postgres, relayed over the session websocket and autosaved to
    the session's open commit.
  - `typst`: fonts and the Universe package cache shared by the browser
    preview and the server, and PDF export with the Typst compiler.
  - `git`: git2 behind one worker thread per repository; a session's
    uncommitted changes are a commit that is still open, kept by a hidden ref
    (`refs/editor/open/<session>/<commit>`).
- `web/`: React with TanStack Router and Query, React Aria and StyleX, built with Vite.
  CodeMirror bound to Yjs for editing; typst.ts compiles the preview in a worker.
  The preview and the server's PDF export must run the same Typst version
  (0.14.2 today: typst.ts 0.7.0 in `web/`, the `typst` crate in `server/`).
  Completion, hover and go-to-definition come from tinymist, running in a second
  worker as WebAssembly (`tinymist-web` 0.14.20, the last release on Typst 0.14.2,
  installed from its GitHub release because npm only has an old build).
- `Dockerfile`: one image; the server also serves the built web app.

## Development

Needs Rust, Node 22 with pnpm, and Docker.

```sh
cp .env.example .env
docker compose up -d                                  # Postgres and a local Dex
dev/seed.sh                                           # a local git remote, `bmt/demo`
(cd server && set -a && . ../.env && set +a && cargo run)   # API on :3000
(cd web && pnpm install && pnpm dev)                  # app on :5173, proxies /api and /auth
```

Open http://localhost:5173. The local Dex (`dev/dex.yaml`) stands in for
id.berkeley.mt and signs everyone in as the same mock person, so no Discord
app or secret is needed. Add a workspace for the repository `bmt/demo` to
edit the seeded files; commits land in `dev/remotes/bmt/demo`.

Checks, as CI runs them:

```sh
(cd server && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
(cd web && pnpm lint && pnpm build)
(cd web && pnpm exec playwright install chromium && pnpm e2e)
```

On a pull request, CI runs the server's checks only if the server changed and the
web app's only if the web app changed. The browser tests run once the pull request
has the `ready to merge` label, in three parts at the same time; until every part
has passed, the `e2e` check doesn't. Add the label last, because every push after it
runs them again. On `main`, both sides' checks always run, and the image is built
only there.

`cargo test` needs the Postgres from `docker compose`. Most of what it runs is
`server/tests/`: each test starts the real server on a database of its own, with
a git remote on disk and a stand-in for id.berkeley.mt, and drives it the way
browsers do, over HTTP and the session websocket. New server behaviour gets a
test there rather than a unit test.

`pnpm e2e` runs the browser tests in `web/e2e` against the real app. It builds
the web app and the server, then starts Postgres, a Dex where each test browser
is a different person, and three servers from :3100 up, each with its own database and
local git remotes, so it doesn't touch your development data. The tests that measure
speed run last in CI, one at a time. Tests set up through the API and
use `web/e2e/support/fixtures.ts` for everything that depends on how the screens
look. `pnpm e2e -g "undo"` runs one test and `pnpm e2e --ui` steps through them.
When a test fails, `pnpm exec playwright show-report` has a screenshot and
the trace of every browser and the server's log; CI keeps the same report as an artifact.

`web/e2e/random.spec.ts` has two or three people do random things in random
order: type, delete, undo, switch files, go offline, stall, reload, rename,
delete files, commit, push from outside, crash the server. Then it checks that
everyone and the server have the same text, that nothing nobody deleted is gone
(or, if its file was deleted, it is shown to its author), that undo only
took back the person's own text, and that a commit has exactly the session. CI
plays a few fixed seeds. `E2E_RUNS=50 pnpm e2e random` plays 50 new ones, as does
the Random e2e workflow, run by hand. A failure prints what happened and the
command that plays it again, like `E2E_SEED=120 pnpm e2e random`.

`cargo test` also rewrites `web/src/lib/generated/`, the TypeScript types of the
API's JSON, from the Rust types; commit what it changes.

## Configuration

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string |
| `PUBLIC_URL` | Where browsers reach the app; the OIDC redirect is `$PUBLIC_URL/auth/callback` |
| `OIDC_ISSUER` | Defaults to `https://id.berkeley.mt` |
| `OIDC_CLIENT_ID` | Defaults to `typst` |
| `OIDC_CLIENT_SECRET` | The client's secret at the issuer |
| `SECRET_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`); encrypts stored refresh tokens |
| `DATA_DIR` | Where workspace clones and the package cache are kept; defaults to `data`. Needs to survive restarts: session autosaves live in the clones |
| `GIT_REMOTE_BASE` | Prefix for a workspace's `owner/name`; defaults to `https://github.com/` |
| `ADMIN_GROUP` | The `groups` value whose members may add workspaces |
| `STAFF_GROUP` | The `groups` value given edit access to each new workspace |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | The GitHub App the server fetches and pushes as (key in PEM form); unset, remotes are used without credentials |
| `GITHUB_WEBHOOK_SECRET` | Verifies deliveries to `/api/github/webhook` (the App's push events); unset, the webhook is off |
| `IDLE_COMMIT_SECS` | How long after its last edit a changed file is committed by itself, if it compiles and has no conflict; defaults to 300 |
| `SYNC_INTERVAL_SECS` | How often repositories with open sessions are checked for outside pushes; defaults to 30 |
| `GIT_TIMEOUT_SECS` | How long the git remote may go silent, or a request for a GitHub token take, before giving up on it; defaults to 20 |
| `TYPST_TIMEOUT_SECS` | How long compiling one document may take; defaults to 30 |
| `GROUP_RECHECK_SECS` | How often a signed-in person's groups are read again from the issuer; defaults to 300 |
| `LIVE_TIMEOUT_SECS` | How long a browser in a session may be silent before it is taken to be gone; browsers send a heartbeat every 5 seconds. Defaults to 30 |
| `OPENROUTER_API_KEY` | Drafts commit descriptions with a fast language model through [OpenRouter](https://openrouter.ai), sending changes, as people edit, only to a provider that doesn't keep them. A workspace's admins can turn it off for that workspace; unset, it is off everywhere |
| `OPENROUTER_URL` | Defaults to `https://openrouter.ai/api/v1` |
| `BIND` | Defaults to `[::]:3000` |
| `STATIC_DIR` | The built web app to serve; set in the image, unset in development |
