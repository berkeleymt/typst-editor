/** What stays in place when something beside or over the text comes and goes. */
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

test('nothing beside the text moves it sideways', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One', 'other.typ': '' }, 'Alice')
  const { page, session } = alice
  const data = Array.from({ length: 12001 }, (_, i) => `a${i}`).join('\n')
  await alice.open('main.typ')
  const place = () =>
    page.locator('.cm-content').evaluate((content) => {
      const { left, width } = content.getBoundingClientRect()
      return { left, width }
    })
  const before = await place()
  await alice.open('other.typ')
  expect((await page.context().request.put(`${session.api}/files/other.typ`, { data })).ok()).toBe(true)
  await expect(page.locator('.cm-line').filter({ hasText: /^a1$/ })).toHaveCount(1)
  // With a scrollbar, and line numbers of more digits.
  expect(await place()).toEqual(before)
  await page.locator('.cm-scroller').evaluate((scroller) => (scroller.scrollTop = scroller.scrollHeight))
  const number = page.locator('.cm-diff-numbers .cm-gutterElement').filter({ hasText: /^12001$/ })
  await expect(number).toHaveCount(1)
  expect(await place()).toEqual(before)
  const digits = await number.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getBoundingClientRect().left
  })
  expect(digits).toBeGreaterThanOrEqual((await page.locator('.cm-gutters').boundingBox())!.x)
})

test("a colleague's cursor and selection do not move the text", async ({ startSession }) => {
  const words = Array.from({ length: 60 }, (_, i) => 'word'.repeat((i % 3) + 1)).join(' ')
  const [alice, bob] = await startSession({ 'main.typ': `${words}\n${words}\n${words}` }, 'Alice', 'Bob')
  await alice.open('main.typ')
  await bob.open('main.typ')
  const { page } = alice
  /** Where every word is. */
  const places = () =>
    page.locator('.cm-content').evaluate((content) => {
      const found: number[][] = []
      const texts = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
      while (texts.nextNode()) {
        for (const { index } of texts.currentNode.nodeValue!.matchAll(/w/g)) {
          const range = document.createRange()
          range.setStart(texts.currentNode, index)
          range.setEnd(texts.currentNode, index + 1)
          const { x, y } = range.getBoundingClientRect()
          found.push([Math.round(x), Math.round(y)])
        }
      }
      return found
    })
  const caret = page.locator('.cm-colleague')
  const before = await places()
  await bob.page.locator('.cm-line').first().click()
  await bob.page.keyboard.press('ControlOrMeta+Home')
  await expect(caret).toHaveCount(1)
  // To the start and the end of each row, past every place where the text wraps.
  for (const key of ['End', 'ArrowRight', 'ArrowLeft', 'ArrowDown', 'End', 'ArrowLeft', 'ArrowDown', 'Home']) {
    const was = await caret.boundingBox()
    await bob.page.keyboard.press(key)
    if (key === 'ArrowRight') await bob.page.keyboard.press(key)
    await expect.poll(() => caret.boundingBox()).not.toEqual(was)
    expect(await places()).toEqual(before)
  }
  await bob.page.keyboard.press('ControlOrMeta+A')
  await expect(page.locator('.cm-colleagueLines')).toHaveCount(1)
  expect(await places()).toEqual(before)
})
