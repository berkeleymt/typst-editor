/** Clicking a file in a big workspace shows it right away. */
import type { Page } from '@playwright/test'

import { expect, test } from './support/fixtures.ts'

/** From pressing the mouse on a file until its text is on screen. */
const BUDGET_MS = 600
/** What a page far from its server waits for each answer, there and back. */
const ROUND_TRIP_MS = 150

test.use({ trace: 'off' })

const names = ['one.typ', 'two.typ', 'three.typ', 'four.typ', 'five.typ']
const opened = Object.fromEntries(names.map((name) => [`a/${name}`, `= Text of ${name}\n`]))
const others = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`docs/${i % 60}/note-${i}.typ`, `= Note ${i}\n`]))

/** Clicks a file in the list and says how long its text took to show, timed in the page. */
async function timeToOpen(page: Page, name: string): Promise<number> {
  const row = page.getByRole('row', { name })
  await row.hover()
  const shown = await page.evaluateHandle((text) => {
    const time = new Promise<number>((resolve) => {
      const pressed = () => {
        const started = performance.now()
        const look = () => {
          if (document.querySelector('.cm-content')?.textContent?.includes(text)) resolve(performance.now() - started)
          else requestAnimationFrame(look)
        }
        look()
      }
      addEventListener('pointerdown', pressed, { once: true, capture: true })
    })
    return { time }
  }, `Text of ${name}`)
  await row.click()
  return shown.evaluate(({ time }) => time)
}

for (const mode of ['reading', 'editing'] as const) {
  test(`a file in a big workspace opens within budget while ${mode}`, async ({ startSession }) => {
    const [{ page, network, session }] = await startSession({ 'main.typ': '= Main\n', ...opened, ...others }, 'Alice')
    await page.goto(mode === 'editing' ? session.link('main.typ') : session.page('main.typ'))
    await expect(page.locator('.cm-content')).toContainText('Main')
    await expect(page.locator('.typst-pages')).toContainText('Main', { timeout: 90_000 })
    network.delay = ROUND_TRIP_MS / 2

    const tries: number[] = []
    for (const name of names) tries.push(await timeToOpen(page, name))
    console.log(`${mode}: opened in ${tries.map((ms) => ms.toFixed(0)).join(', ')} ms`)
    expect(tries.sort((a, b) => a - b)[2]).toBeLessThan(BUDGET_MS)
  })
}

test('files only pointed at are not kept open, and one deleted meanwhile can be made again', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'a.typ': 'First', 'b.typ': 'Second' }, 'Alice', 'Bob')
  await alice.open('main.typ')
  await bob.open('main.typ')
  const frames: string[] = []
  const files = alice.page.getByRole('treegrid', { name: 'Files' })
  alice.page.on('websocket', (ws) =>
    ws.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' || (payload[0] !== 0 && payload[0] !== 4)) return
      frames.push(`${payload[0] === 0 ? 'open' : 'close'} ${payload.subarray(2, 2 + payload[1]).toString()}`)
    }),
  )
  await alice.page.reload()
  await alice.page.locator('.cm-content').waitFor()
  await files.getByRole('row', { name: 'a.typ' }).hover()
  await expect.poll(() => frames).toContain('open a.typ')
  await files.getByRole('row', { name: 'b.typ' }).hover()
  await expect.poll(() => frames).toContain('open b.typ')
  await expect.poll(() => frames).toContain('close a.typ')

  // Alice still points at b.typ.
  const { request } = bob.page.context()
  const url = `${bob.session.api}/files/b.typ`
  expect((await request.delete(url)).ok()).toBe(true)
  await expect(files.getByRole('row', { name: 'b.typ' }).getByRole('img', { name: 'deleted' })).toBeVisible()
  expect((await request.put(url, { data: 'Third' })).ok()).toBe(true)
  await expect(files.getByRole('row', { name: 'b.typ' }).getByRole('img', { name: 'deleted' })).toBeHidden()
  await files.getByRole('row', { name: 'b.typ' }).click()
  await expect(alice.page.locator('.cm-content')).toHaveText('Third')
})

test('Home and End reach both ends of a list longer than the screen', async ({ startSession }) => {
  const [{ page, session }] = await startSession({ 'main.typ': '= Main\n', ...others }, 'Alice')
  await page.goto(session.link('main.typ'))
  await expect(page.locator('.cm-content')).toContainText('Main')
  const list = page.getByRole('treegrid', { name: 'Files' })
  await list.getByRole('row', { name: 'note-0.typ' }).focus()
  await page.keyboard.press('End')
  await expect(list.getByRole('row', { name: 'main.typ' })).toBeFocused()
  await expect(list.getByRole('row', { name: 'main.typ' })).toBeInViewport()
  await page.keyboard.press('Home')
  await expect(list.getByRole('row', { name: 'docs' })).toBeFocused()
  await expect.poll(() => list.evaluate((e) => e.scrollTop)).toBe(0)
})

test('the name of a new file can be typed when its folder is out of sight', async ({ startSession }) => {
  const [{ page, session }] = await startSession({ 'main.typ': '= Main\n', ...others }, 'Alice')
  await page.goto(session.link('docs/9/note-9.typ'))
  await expect(page.locator('.cm-content')).toContainText('Note 9')
  const list = page.getByRole('treegrid', { name: 'Files' })
  await expect.poll(() => list.evaluate((e) => e.scrollTop)).toBe(0)
  await page.getByRole('button', { name: 'New file' }).click()
  const field = page.getByRole('textbox', { name: 'File name' })
  await expect(field).toBeFocused()
  await expect(field).toBeInViewport()

  await page.keyboard.type('half')
  await list.evaluate((e) => (e.scrollTop = 0))
  await expect(list.getByRole('row', { name: 'note-0.typ' })).toBeInViewport()
  await page.keyboard.type('-typed.typ')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/half-typed\.typ/)
})
