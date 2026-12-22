/**
 * The latency budgets from the design: how long quick open takes to show
 * results, how long a keystroke takes to reach the preview, and that a second
 * visit doesn't download the compiler again.
 *
 * Budgets are generous so a slow CI machine doesn't fail them by chance; they
 * catch a change that makes something several times slower.
 */
import type { Page } from '@playwright/test'

import { handbook } from './support/documents.ts'
import { expect, LOADING, test } from './support/fixtures.ts'

const BUDGET = {
  /** Typing in quick open until the matching file is listed. */
  quickOpenMs: 150,
  /** Typing in the editor until the preview shows the new text. */
  keystrokeToPreviewMs: 1500,
  /** Opening a session on a second visit until the preview is drawn. */
  warmPreviewMs: 6000,
}

// Tracing copies the whole page at every step, which takes longer than what is measured here.
test.use({ trace: 'off' })

const previewText = (page: Page) => page.locator('.typst-page').first()

test('quick open, keystroke to preview, and a warm second visit stay within budget', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '= Demo\n', 'handbook/welcome.typ': '= Welcome\n' }, 'Alice')
  const { page } = person
  await person.open('handbook/welcome.typ')

  // Quick open: results are filtered in the browser, so this is nearly instant.
  await page.keyboard.press('Control+p')
  const box = page.getByRole('searchbox')
  await box.waitFor()
  const found = page.getByRole('menuitem', { name: 'welcome.typ' }).first()
  const tries: number[] = []
  for (let i = 0; i < 5; i++) {
    await box.fill('main')
    await found.waitFor({ state: 'detached' })
    // Timed in the page: Playwright's own steps take most of the budget on a slow machine.
    const typed = await box.evaluateHandle((box) => {
      const dialog = box.closest('[role=dialog]')!
      const ms = new Promise<number>((resolve) =>
        box.addEventListener('input', () => {
          const started = performance.now()
          const look = () => {
            if (dialog.textContent!.includes('welcome.typ')) resolve(performance.now() - started)
            else requestAnimationFrame(look)
          }
          look()
        }, { once: true, capture: true }),
      )
      return { ms }
    })
    await box.fill('welc')
    tries.push(await typed.evaluate(({ ms }) => ms))
  }
  // The middle one, since a single try can land on a pause of the machine's.
  const quickOpen = tries.sort((a, b) => a - b)[2]
  await page.keyboard.press('Escape')

  // Keystroke to preview, with the compiler already loaded.
  await page.keyboard.press('Control+p')
  await box.fill('main.typ')
  await page.keyboard.press('Enter')
  await previewText(page).waitFor(LOADING)
  await person.content.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('\n\nFirst')
  await expect(person.preview).toContainText('First')
  let started = performance.now()
  await page.keyboard.type(' zebra')
  await expect(person.preview).toContainText('zebra', { timeout: 30_000 })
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
  await previewText(page).waitFor(LOADING)
  const warm = performance.now() - started

  console.log(
    `quick open ${quickOpen.toFixed(0)} ms, keystroke to preview ${keystroke.toFixed(0)} ms, warm preview ${warm.toFixed(0)} ms`,
  )
  expect(downloaded, 'downloaded again on a second visit').toEqual([])
  expect(quickOpen).toBeLessThan(BUDGET.quickOpenMs)
  expect(keystroke).toBeLessThan(BUDGET.keystrokeToPreviewMs)
  expect(warm).toBeLessThan(BUDGET.warmPreviewMs)
})

for (const count of [12, 52] as const) {
  test(`typing in a chapter of a ${count}-page document reaches the preview within budget`, async ({ startSession }) => {
    const [person] = await startSession(handbook(count), 'Alice')
    const { page } = person
    await person.open('main.typ')
    await page.getByRole('button', { name: 'Keep previewing this file' }).click()
    await expect(page.locator('.typst-page')).toHaveCount(count, LOADING)
    await person.switchTo('chapters/02.typ')
    await person.typeAtEndOf(1, ' ')
    await page.waitForTimeout(2000)

    const times: number[] = []
    for (const letter of 'zqzqzq') {
      // In place before the key is pressed, or the press could be missed.
      const typed = await page.evaluateHandle(() => {
        const pages = document.querySelector('.typst-pages')!.shadowRoot!
        const before = pages.textContent
        const pressed = new Promise<number>((resolve) =>
          addEventListener('keydown', () => resolve(performance.now()), { once: true, capture: true }),
        )
        const drawn = new Promise<number>((resolve) => {
          const observer = new MutationObserver(() => {
            if (pages.textContent === before) return
            observer.disconnect()
            // The frame after the one that draws it.
            requestAnimationFrame(() => setTimeout(() => resolve(performance.now())))
          })
          observer.observe(pages, { childList: true, subtree: true })
        })
        return { ms: Promise.all([pressed, drawn]).then(([from, to]) => to - from) }
      })
      await page.keyboard.type(letter)
      times.push(await typed.evaluate(({ ms }) => ms))
      await page.waitForTimeout(1500)
    }
    console.log(`${count} pages, keystroke to preview: ${times.map((time) => time.toFixed(0)).join(', ')} ms`)
    const median = times.toSorted((a, b) => a - b)[3]
    expect(median).toBeLessThan(BUDGET.keystrokeToPreviewMs)
  })
}
