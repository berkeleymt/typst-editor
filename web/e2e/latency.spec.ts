/**
 * The latency budgets from the design: how long quick open takes to show
 * results, how long a keystroke takes to reach the preview, and that a second
 * visit doesn't download the compiler again.
 *
 * Budgets are generous so a slow CI machine doesn't fail them by chance; they
 * catch a change that makes something several times slower.
 */
import { expect, type Page, test } from '@playwright/test'

const BUDGET = {
  /** Typing in quick open until the matching file is listed. */
  quickOpenMs: 150,
  /** Typing in the editor until the preview shows the new text. */
  keystrokeToPreviewMs: 1500,
  /** Opening a session on a second visit until the preview is drawn. */
  warmPreviewMs: 6000,
}

async function signIn(page: Page) {
  await page.goto('/')
  await page.getByText('Sign in with Discord').click()
  await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
}

async function openSession(page: Page) {
  // The demo workspace points at the repository `dev/seed.sh` creates.
  await page.request.post('/api/workspaces', { data: { slug: 'demo', name: 'Demo', repo: 'bmt/demo' } })
  await page.goto('/w/demo')
  await page.getByRole('button', { name: 'New session' }).click()
  await page.getByText('Files').waitFor()
}

const previewText = (page: Page) => page.locator('.typst-pages svg').first()

test('quick open, keystroke to preview, and a warm second visit stay within budget', async ({ page }) => {
  await signIn(page)
  await openSession(page)

  // Quick open: results are filtered in the browser, so this is nearly instant.
  await page.keyboard.press('Control+p')
  const box = page.getByRole('combobox')
  await box.waitFor()
  let started = performance.now()
  await box.fill('welc')
  await page.getByRole('option', { name: 'handbook/welcome.typ' }).waitFor()
  const quickOpen = performance.now() - started
  await page.keyboard.press('Escape')

  // Keystroke to preview, with the compiler already loaded.
  await page.keyboard.press('Control+p')
  await box.fill('main.typ')
  await page.keyboard.press('Enter')
  await previewText(page).waitFor({ timeout: 90_000 })
  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('\n\nFirst')
  await expect(page.locator('.typst-pages')).toContainText('First')
  started = performance.now()
  await page.keyboard.type(' zebra')
  await expect(page.locator('.typst-pages')).toContainText('zebra', { timeout: 30_000 })
  const keystroke = performance.now() - started

  // A second visit: the compiler, fonts and built assets come from the browser.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  const downloaded: string[] = []
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname
    const forever = path.startsWith('/assets/') || path.startsWith('/api/typst/fonts/')
    if (forever && !response.fromServiceWorker()) downloaded.push(path)
  })
  started = performance.now()
  await page.reload()
  await previewText(page).waitFor({ timeout: 90_000 })
  const warm = performance.now() - started

  console.log(
    `quick open ${quickOpen.toFixed(0)} ms, keystroke to preview ${keystroke.toFixed(0)} ms, warm preview ${warm.toFixed(0)} ms`,
  )
  expect(downloaded, 'downloaded again on a second visit').toEqual([])
  expect(quickOpen).toBeLessThan(BUDGET.quickOpenMs)
  expect(keystroke).toBeLessThan(BUDGET.keystrokeToPreviewMs)
  expect(warm).toBeLessThan(BUDGET.warmPreviewMs)
})
