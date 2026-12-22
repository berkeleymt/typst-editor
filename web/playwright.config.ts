import { defineConfig } from '@playwright/test'

/** What these measure would be off with other tests running at the same time. */
const TIMED = /(latency|open-speed|startup)\.spec\.ts/

const { CI } = process.env

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/support/setup.ts',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  // Each worker has a server of its own. Tests mostly wait, so this is more than the two CPUs in CI.
  workers: 3,
  fullyParallel: true,
  forbidOnly: !!CI,
  reporter: [['list'], ['html', { open: 'never' }]],
  projects: [
    // A teardown runs once everything else is over, even when some of it failed. It also ignores
    // which tests were asked for, so elsewhere than in CI they are ordinary tests.
    { name: 'app', testIgnore: TIMED, teardown: CI ? 'timed' : undefined },
    { name: 'timed', testMatch: TIMED, workers: 1 },
  ],
  use: {
    viewport: { width: 1400, height: 850 },
    serviceWorkers: 'allow',
    // Copies of the page at every step, without the screenshots, which take as much work as a tenth of the tests.
    trace: { mode: 'retain-on-failure', screenshots: false, snapshots: true, sources: true },
    screenshot: 'only-on-failure',
  },
})
