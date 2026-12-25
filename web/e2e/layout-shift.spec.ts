/** What stays in place when something is opened or closed. */
import { canType, expect, test } from './support/fixtures.ts'

// They take up room, as with a mouse.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } })

test("nothing in a file's row moves when it is opened or closed", async ({ startSession }) => {
  const [alice] = await startSession({ 'notes/a.typ': '' }, 'Alice')
  const { page, session } = alice
  await alice.useVim()
  await alice.open('notes/a.typ')
  // Only the heading has a fold arrow beside it, and is out of sight after scrolling.
  const text = `= Heading\n${Array.from({ length: 200 }, (_, i) => `${i % 30 === 0 ? '\n' : ''}a${i}`).join('\n')}`
  expect((await page.context().request.put(`${session.api}/files/notes/a.typ`, { data: text })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=notes/a.typ&changes=notes/a.typ`)
  await expect.poll(() => canType(page)).toBe(true)

  const shown = page.locator('.cm-diff-row')
  const closed = page.locator('.cm-diff-file')
  const places = () =>
    page.evaluate(() => {
      const row = [...document.querySelectorAll('.cm-diff-row')].find((row) => getComputedStyle(row).visibility !== 'hidden')!
      const label = document.createRange()
      label.selectNodeContents([...row.querySelector('a')!.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!)
      return [row, row.querySelector('button')!, row.querySelector('[title]')!, label, row.lastElementChild!.lastElementChild!].map((part) => {
        const { x, y } = part.getBoundingClientRect()
        return [x, y].map((at) => Math.round(at * 10) / 10)
      }).concat([[Math.round(row.getBoundingClientRect().right * 10) / 10, 0]])
    })
  await expect(shown).toContainText('+')
  const open = await places()
  await shown.click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(1)
  expect(await places()).toEqual(open)
  await closed.click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(0)
  expect(await places()).toEqual(open)

  await page.locator('.cm-scroller').evaluate((scroller) => (scroller.scrollTop = 3000))
  await expect(page.locator('.cm-line').filter({ hasText: /^a1$/ })).toHaveCount(0)
  expect(await places()).toEqual(open)
  await shown.last().click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(1)
  expect(await places()).toEqual(open)
})

test('closing a file with the keyboard keeps its row at the top', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page, session } = alice
  await alice.useVim()
  await alice.open('a.typ')
  for (const name of ['a', 'b']) {
    const data = Array.from({ length: 80 }, (_, i) => `${name}${i}`).join('\n')
    expect((await page.context().request.put(`${session.api}/files/${name}.typ`, { data })).ok()).toBe(true)
  }
  await page.goto(`${new URL(page.url()).pathname}?file=b.typ&changes=b.typ`)
  await expect.poll(() => canType(page)).toBe(true)
  const row = page.locator('.cm-diff-row:visible').filter({ hasText: 'b.typ' })
  const top = async () => (await row.boundingBox())!.y
  const atTop = (await page.locator('.cm-scroller').boundingBox())!.y
  await page.locator('.cm-line').filter({ hasText: /^b1$/ }).click()
  for (const key of '40j') await page.keyboard.press(key)
  await expect(page.locator('.cm-line.cm-activeLine')).toHaveText('b41')
  await expect.poll(top).toBe(atTop)
  await page.keyboard.press('z')
  await page.keyboard.press('c')
  await expect(page.locator('.cm-diff-file').filter({ hasText: 'b.typ' })).toHaveCount(1)
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect(await top()).toBeCloseTo(atTop, 1)

  // The row of the file above covers some of its text, wherever the cursor is.
  await page.locator('.cm-scroller').evaluate((scroller) => (scroller.scrollTop -= 200))
  await expect.poll(top).toBeCloseTo(atTop + 200, 1)
  await page.keyboard.press('Shift+H')
  const active = page.locator('.cm-line.cm-activeLine')
  await expect(active).toHaveText(/^a\d+$/)
  // To the first line in sight, so it scrolls by less than a line.
  expect(await top() - atTop - 200).toBeLessThan(24)
})

test('opening a change does not move the text sideways', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\n= Two\nThree' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  // A heading has a fold arrow beside it.
  await alice.typeAtEndOf(2, '!')
  await expect.poll(() => alice.markedLines()).toEqual(['2 changed'])
  const left = () => page.locator('.cm-line').first().evaluate((line) => line.getBoundingClientRect().left)
  const before = await left()
  await page.locator('.cm-change').click()
  await expect(page.locator('.cm-oldLine')).toHaveText('= Two')
  expect(await left()).toBe(before)
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-oldLine')).toHaveCount(0)
  expect(await left()).toBe(before)
})
