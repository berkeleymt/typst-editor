FROM node:22-slim AS web
WORKDIR /web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/patches ./patches
RUN pnpm install --frozen-lockfile
COPY web ./
RUN pnpm build

FROM rust:1-slim-bookworm AS server
WORKDIR /server
# libgit2 talks to GitHub over HTTPS through OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends libssl-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
# Build dependencies first so source changes don't rebuild them.
COPY server/Cargo.toml server/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release --locked && rm -rf src
COPY server ./
RUN touch src/main.rs && cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home app
COPY --from=server /server/target/release/typst-editor /usr/local/bin/typst-editor
COPY --from=web /web/dist /srv/web
USER app
ENV STATIC_DIR=/srv/web
EXPOSE 3000
CMD ["typst-editor"]
