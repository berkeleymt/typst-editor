import { defineConfig } from '@playwright/test'

import { APP_URL } from './e2e/support/server.ts'

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/support/setup.ts',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  // One server, and the latency budgets need the machine to themselves.
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: APP_URL,
    viewport: { width: 1400, height: 850 },
    serviceWorkers: 'allow',
    trace: 'retain-on-failure',
  },
})
