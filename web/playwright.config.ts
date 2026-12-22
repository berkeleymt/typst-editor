import { defineConfig } from '@playwright/test'

// Runs against a server that is already up (see the README): the built app
// served by the Rust server, with the dev Dex, Postgres and `dev/seed.sh`.
export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  workers: 1,
  use: {
    baseURL: process.env.APP_URL ?? 'http://localhost:3000',
    viewport: { width: 1400, height: 850 },
    serviceWorkers: 'allow',
  },
})
