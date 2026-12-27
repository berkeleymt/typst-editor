/** A tab comes back as it was left: the cursor, the row at the top and what is folded. */
import type { Page } from '@playwright/test'

import { canType, expect, test } from './support/fixtures.ts'

const LINES = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}`)
const LONG = ['= Folded', 'hidden', '= Rest', ...LINES].join('\n')
const editor = (page: Page) => page.locator('.cm-content')
const activeLine = (page: Page) => page.locator('.cm-activeLine')
const folds = (page: Page) => page.locator('.cm-foldPlaceholder')

/** The line at the top edge of the editor, or that far below it. */
const topLine = (page: Page, below = 0) =>
  page.locator('.cm-scroller').first().evaluate((scroller, below) => {
    const top = scroller.getBoundingClientRect().top + below
    return [...scroller.querySelectorAll('.cm-line')].find((line) => line.getBoundingClientRect().bottom > top + 2)?.textContent
  }, below)

async function scrollTo(page: Page, text: string) {
  const scroller = page.locator('.cm-scroller').first()
  await expect(async () => {
    await scroller.evaluate((scroller, text) => {
      const line = [...scroller.querySelectorAll('.cm-line')].find((line) => line.textContent === text)
      scroller.scrollTop += line ? line.getBoundingClientRect().top - scroller.getBoundingClientRect().top : 300
    }, text)
    expect(await topLine(page)).toBe(text)
  }).toPass()
}

async function foldFirst(page: Page) {
  await page.locator('.cm-gutters').hover()
  await page.locator('.cm-foldGutter').getByTitle('Fold line').filter({ visible: true }).first().click()
  await expect(folds(page)).toHaveCount(1)
}

test('a file comes back as it was left, also after a reload and with what others typed above', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'long.typ': LONG, 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('long.typ')
  await alice.fileRow('long.typ').dblclick()
  await foldFirst(page)
  await scrollTo(page, 'Line 100')
  await page.locator('.cm-line', { hasText: /^Line 105$/ }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+ArrowLeft')

  const isAsLeft = async () => {
    await expect(activeLine(page)).toHaveText('Line 105')
    await expect.poll(() => topLine(page)).toBe('Line 100')
  }
  await alice.fileRow('other.typ').click()
  await expect(editor(page)).toHaveText('Other')
  await alice.fileRow('long.typ').click()
  await isAsLeft()

  // The place is in the text, not at a line number.
  await alice.fileRow('other.typ').click()
  await expect(editor(page)).toHaveText('Other')
  await bob.open('long.typ')
  await bob.typeAtEndOf(4, '\nNew one\nNew two')
  await alice.fileRow('long.typ').click()
  await isAsLeft()
  await page.reload()
  await isAsLeft()

  // The selection too, and the fold is out of sight above.
  await page.keyboard.type('!')
  await expect(activeLine(page)).toHaveText('Line 10!')
  await page.locator('.cm-scroller').first().evaluate((scroller) => (scroller.scrollTop = 0))
  await expect(folds(page)).toHaveCount(1)
})

test('a file keeps its place when it is renamed, and closing its tab forgets it', async ({ startSession }) => {
  const [alice] = await startSession({ 'long.typ': LONG, 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('long.typ')
  await alice.fileRow('long.typ').dblclick()
  await scrollTo(page, 'Line 100')
  await page.locator('.cm-line', { hasText: /^Line 105$/ }).click()
  await alice.rename('long.typ', 'moved.typ')
  await expect(page).toHaveURL(/moved\.typ/)
  await expect(activeLine(page)).toHaveText('Line 105')
  await expect.poll(() => topLine(page)).toBe('Line 100')

  await alice.fileRow('other.typ').dblclick()
  await expect(editor(page)).toHaveText('Other')
  await page.getByRole('button', { name: 'Close moved.typ' }).click()
  await alice.fileRow('moved.typ').click()
  await expect.poll(() => topLine(page)).toBe('= Folded')
})

test('a file has a place of its own at each commit', async ({ startSession }) => {
  const [alice] = await startSession({ 'long.typ': LONG }, 'Alice')
  const { page, session } = alice
  await alice.open('long.typ')
  await scrollTo(page, 'Line 100')
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await alice.fileRow('long.typ').dblclick()
  await page.goto(`${session.page('long.typ')}?commit=${entries[0].id}`)
  await expect(page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await expect.poll(() => topLine(page)).toBe('= Folded')
  await scrollTo(page, 'Line 50')
  await page.getByRole('tab').first().click()
  await expect(page.getByRole('link', { name: 'Open current file' })).toHaveCount(0)
  await expect.poll(() => topLine(page)).toBe('Line 100')
  await page.getByRole('tab').last().click()
  await expect.poll(() => topLine(page)).toBe('Line 50')
})

test('the changes come back as they were left, also after a reload and with what others typed above', async ({ startSession }) => {
  const long = LINES.join('\n')
  const [alice, bob] = await startSession({ 'a.typ': long, 'b.typ': long, 'c.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('c.typ')
  for (const path of ['a.typ', 'b.typ']) await alice.replace(path, long.replace('Line 100', 'Line 100!'))
  await page.goto(`${alice.session.workspacePage}?changes`)
  await expect(folds(page)).toHaveText(['96 unchanged lines', '97 unchanged lines', '96 unchanged lines', '97 unchanged lines'])

  // Both files open their first half.
  await folds(page).nth(2).click()
  await folds(page).nth(0).click()
  await scrollTo(page, 'Line 98')
  const removed = page.locator('.cm-line.cm-diff-removed').last()
  await removed.click()
  await page.keyboard.press('Home')
  // A file's header covers the first lines.
  const top = await topLine(page, 36)

  const isAsLeft = async () => {
    await expect(page.locator('.cm-line.cm-diff-removed.cm-activeLine')).toHaveText('Line 100')
    await expect.poll(() => topLine(page, 36)).toBe(top)
    await expect(folds(page)).toHaveCount(1)
  }
  await alice.fileRow('c.typ').click()
  await expect(editor(page)).toHaveText('Other')
  await bob.open('a.typ')
  await bob.typeAtEndOf(4, '\nNew one\nNew two')
  await page.getByRole('tab', { name: /changes/i }).click()
  await isAsLeft()
  await page.reload()
  await isAsLeft()

  // The file asked for wins from where the tab was.
  await page.goto(`${alice.session.workspacePage}?changes&file=a.typ`)
  await expect.poll(() => topLine(page)).toBe('Line 1')
})

test('what others type at the end of a selection is not in it, and at the end of a folded section it is folded', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'draft\n= Last\nhidden', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await alice.fileRow('main.typ').dblclick()
  await foldFirst(page)
  for (const [from, select] of [['Home', 'Shift+End'], ['End', 'Shift+Home']]) {
    await page.locator('.cm-line').first().click()
    await page.keyboard.press(from)
    await page.keyboard.press(select)
    await alice.fileRow('other.typ').click()
    await expect(editor(page)).toHaveText('Other')
    await bob.open('main.typ')
    await bob.typeAtEndOf(1, ' (reviewed)')
    await bob.typeAtEndOf(3, ' and more')
    await expect.poll(() => bob.savedText('main.typ')).toContain('and more')
    await alice.fileRow('main.typ').click()
    await expect(folds(page)).toHaveCount(1)
    await expect(editor(page)).not.toContainText('more')
    await expect(page.locator('.cm-line').first()).toHaveText('draft (reviewed)')
    await page.keyboard.type('draft')
    await expect(page.locator('.cm-line').first()).toHaveText('draft (reviewed)')
    await page.keyboard.press('Backspace')
    await expect(page.locator('.cm-line').first()).toHaveText('draf (reviewed)')
    await page.keyboard.type('t')
    await expect(bob.content).toContainText('(reviewed)')
    await expect.poll(() => bob.savedText('main.typ')).toContain('draft (reviewed)')
    await bob.deleteLastCharacters(3, ' and more'.length)
    await bob.deleteLastCharacters(1, ' (reviewed)'.length)
    await expect.poll(() => alice.savedText('main.typ')).toBe('draft\n= Last\nhidden')
    await expect(page.locator('.cm-line').first()).not.toContainText('reviewed')
  }
})

test('a jump to a line is for the version it was made in', async ({ startSession }) => {
  const [alice] = await startSession({ 'long.typ': LONG }, 'Alice')
  const { page, session } = alice
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await alice.open('long.typ')
  await alice.fileRow('long.typ').dblclick()
  await page.goto(`${session.page('long.typ')}?commit=${entries[0].id}`)
  await expect(page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await scrollTo(page, 'Line 50')
  await alice.fileRow('long.typ').dblclick()
  await page.goto(`${session.page('long.typ')}?line=103`)
  await expect(activeLine(page)).toHaveText('Line 100')
  await page.getByRole('tab').last().click()
  await expect(page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await expect.poll(() => topLine(page)).toBe('Line 50')
})

test('the changes come back with every cursor when their files load one after the other', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One', 'b.typ': 'Two' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  for (const path of ['a.typ', 'b.typ']) await alice.replace(path, 'needle')
  await page.goto(`${alice.session.workspacePage}?changes`)
  const lines = page.locator('.cm-line:not(.cm-diff-removed)', { hasText: /needle|found/ })
  await expect(lines).toHaveText(['needle', 'needle'])
  // Until the files have connected, typing is refused with a message.
  await expect.poll(() => canType(page)).toBe(true)
  await lines.first().dblclick()
  await page.keyboard.press('ControlOrMeta+Shift+L')
  await page.keyboard.type('found')
  await expect(lines).toHaveText(['found', 'found'])
  await expect.poll(() => alice.savedText('b.typ')).toBe('found')

  let load = () => {}
  const isAsked = new Promise<void>((resolve) => (load = resolve))
  await page.route('**/base/b.typ*', async (route) => {
    await isAsked
    await route.continue()
  })
  await page.reload()
  await expect(lines).toHaveText(['found'])
  load()
  await expect(lines).toHaveText(['found', 'found'])
  await expect.poll(() => canType(page)).toBe(true)
  await page.locator('.cm-content').focus()
  // The editor puts the browser's own cursor in the text some milliseconds after it gets the focus.
  await expect.poll(() => page.evaluate(() => getSelection()?.rangeCount)).toBe(1)
  await page.keyboard.type('!')
  await expect(lines).toHaveText(['found!', 'found!'])
})

test('a file chosen in the list of changes is only shown first on that visit', async ({ startSession }) => {
  const long = LINES.join('\n')
  const [alice] = await startSession({ 'a.typ': '', 'c.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('c.typ')
  await alice.replace('a.typ', long)
  await alice.fileRow('c.typ').dblclick()
  await (await alice.openChanges()).getByRole('row', { name: 'a.typ' }).click()
  await expect.poll(() => topLine(page)).toBe('Line 1')
  await page.locator('.cm-scroller').first().hover()
  await page.mouse.wheel(0, 10)
  await scrollTo(page, 'Line 100')
  // A file's header covers the first lines.
  const top = await topLine(page, 36)
  await page.goBack()
  await expect(editor(page)).toHaveText('Other')
  await page.goForward()
  await expect.poll(() => topLine(page, 36)).toBe(top)
})

test("a commit's changes come back as they were left, also after a reload", async ({ startSession }) => {
  const long = LINES.join('\n')
  const [alice] = await startSession({ 'a.typ': long, 'b.typ': long, 'c.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  for (const path of ['a.typ', 'b.typ']) await alice.replace(path, long.replace('Line 100', 'Line 100!'))
  await alice.commit('Change two files')
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await alice.open('c.typ')
  await alice.fileRow('c.typ').dblclick()
  await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  await expect(folds(page)).toHaveCount(4)

  const toggle = (name: string) => page.getByRole('article').getByRole('button', { name, exact: true, expanded: name === 'a.typ' })
  await toggle('a.typ').first().click()
  await expect(folds(page)).toHaveCount(2)
  await folds(page).first().click()
  await scrollTo(page, 'Line 90')
  const top = await topLine(page, 36)
  await page.locator('.cm-line.cm-diff-removed').click()

  const isAsLeft = async () => {
    await expect(page.locator('.cm-line.cm-diff-removed.cm-activeLine')).toHaveText('Line 100')
    await expect.poll(() => topLine(page, 36)).toBe(top)
    await expect(folds(page)).toHaveCount(1)
  }
  await page.getByRole('tab', { name: 'c.typ' }).click()
  await expect(editor(page)).toHaveText('Other')
  await page.getByRole('tab', { name: /Change two files/ }).click()
  await isAsLeft()
  await page.reload()
  await isAsLeft()
  await page.locator('.cm-scroller').first().evaluate((scroller) => scroller.scrollTo(0, 0))
  await expect(page.getByRole('article').getByRole('button', { name: 'a.typ', exact: true })).toHaveAttribute('aria-expanded', 'false')
})

test("a commit opened from a file's history keeps that file first after a reload", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  await alice.replace('a.typ', 'A, more')
  await alice.replace('b.typ', 'B, more')
  await alice.commit('Change two files')
  await alice.open('b.typ')
  await page.getByRole('button', { name: 'File history' }).click()
  await page.getByRole('row', { name: 'Change two files' }).click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  const header = (path: string) => page.getByRole('article').getByRole('button', { name: path, exact: true })
  const isAsLeft = async () => {
    // Nothing is saved before the text is there.
    await expect(editor(page)).toContainText('B, more')
    await expect(header('b.typ')).toHaveAttribute('aria-expanded', 'true')
    await expect(header('a.typ')).toHaveAttribute('aria-expanded', 'false')
    // The header at the top is not in the text, so it comes last in the page.
    expect((await header('b.typ').boundingBox())!.y).toBeLessThan((await header('a.typ').boundingBox())!.y)
  }
  await isAsLeft()
  await page.reload()
  await isAsLeft()
})

test('a long comparison of a settled conflict comes back where it was left', async ({ startSession, server }) => {
  const long = (word: string) => LINES.map((line) => `${line} ${word}`).join('\n')
  const [alice] = await startSession({ 'long.typ': long('before'), 'other.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  await alice.replace('long.typ', long('here'))
  server.push(session.repo, { 'long.typ': long('there') })
  await alice.settle('long.typ', 'theirs')
  await alice.replace('other.typ', 'Other, changed')
  await alice.commit('Settle it')
  await alice.open('other.typ')
  await alice.fileRow('other.typ').dblclick()
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  await expect(page.getByRole('article')).toContainText('Line 1 here')

  const scroller = page.locator('.cm-scroller').first()
  await scroller.hover()
  await page.mouse.wheel(0, 1500)
  const top = () => scroller.evaluate((dom) => Math.round(dom.scrollTop))
  await expect.poll(top).toBe(1500)
  await page.getByRole('tab', { name: 'other.typ' }).click()
  await expect(editor(page)).toHaveText('Other, changed')
  await page.getByRole('tab', { name: /Settle it/ }).click()
  await expect.poll(top).toBe(1500)
  await page.reload()
  await expect.poll(top).toBe(1500)
})

test("a commit's changes come back to the same words of a file's first line after the window got narrower", async ({ startSession }) => {
  const [alice] = await startSession({ 'other.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  await alice.replace('long.typ', Array.from({ length: 3000 }, (_, i) => `word${i + 1}`).join(' '))
  await alice.commit('Add one long line')
  await alice.open('other.typ')
  await alice.fileRow('other.typ').dblclick()
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  await expect(editor(page)).toContainText('word1 word2')

  const scroller = page.locator('.cm-scroller').first()
  await scroller.hover()
  await page.mouse.wheel(0, 1500)
  await expect.poll(() => scroller.evaluate((dom) => Math.round(dom.scrollTop))).toBe(1500)
  /** The number of a word in the first row that is all in sight, below the header. */
  const wordAtTop = () =>
    scroller.evaluate((dom) => {
      const { left, top } = dom.getBoundingClientRect()
      const at = document.caretRangeFromPoint(left + 100, top + 60)!
      return Number(/word(\d+)/.exec(at.startContainer.textContent!.slice(at.startOffset))?.[1])
    })
  const before = await wordAtTop()
  expect(before).toBeGreaterThan(200)
  await page.getByRole('tab', { name: 'other.typ' }).click()
  await expect(editor(page)).toHaveText('Other')
  await page.setViewportSize({ width: 1000, height: 850 })
  await page.getByRole('tab', { name: /Add one long line/ }).click()
  await expect.poll(async () => Math.abs((await wordAtTop()) - before)).toBeLessThan(15)
})
