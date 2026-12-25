/** What stays in place when something is opened or closed. */
import { canType, expect, test } from './support/fixtures.ts'

// They take up room, as with a mouse.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } })

test("nothing in a file's row moves when it is opened or closed", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '' }, 'Alice')
  const { page, session } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const text = Array.from({ length: 60 }, (_, i) => `a${i}`).join('\n')
  expect((await page.context().request.put(`${session.api}/files/a.typ`, { data: text })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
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
        return [Math.round(x), Math.round(y)]
      }).concat([[Math.round(row.getBoundingClientRect().right), 0]])
    })
  const open = await places()
  await shown.click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(1)
  expect(await places()).toEqual(open)
  await closed.click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(0)
  expect(await places()).toEqual(open)

  await page.locator('.cm-scroller').evaluate((scroller) => (scroller.scrollTop = 200))
  await expect(page.locator('.cm-line').filter({ hasText: /^a0$/ })).not.toBeInViewport()
  await expect.poll(places).toEqual(open)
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
