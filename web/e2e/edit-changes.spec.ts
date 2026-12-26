/** Typing right in the "Uncommitted changes" tab. */
import type { Page } from '@playwright/test'

import { canType, expect, namesIn, type Person, saying, test } from './support/fixtures.ts'

const shown = (page: Page) =>
  page.locator('.cm-line').evaluateAll((lines) =>
    lines.map((line) => `${line.classList.contains('cm-diff-added') ? '+' : line.classList.contains('cm-diff-removed') ? '-' : ' '}${line.textContent}`),
  )

/** Opens the changes with these texts saved over the committed ones. */
async function openChanges({ page, session }: Person, files: Record<string, string>, { isOffline = false } = {}) {
  for (const [path, data] of Object.entries(files)) {
    expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
  }
  const [first] = Object.keys(files)
  await page.goto(`${new URL(page.url()).pathname}?file=${first}&changes=${first}`)
  const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
  for (const path of Object.keys(files)) await expect(page.getByRole('link', { name: `Edit file ${path}` })).toBeVisible()
  await expect(page.getByText('Loading…')).toHaveCount(0)
  if (!isOffline) await expect.poll(() => canType(page)).toBe(true)
  return buffer
}

const line = (page: Page, text: string, kind = 'added') => page.locator(`.cm-line.cm-diff-${kind}`).filter({ hasText: saying(text) })

for (const keys of ['normal', 'vim']) {
  test(`typing in the changes edits each file, with ${keys} keys`, async ({ startSession }) => {
    const [alice, bob] = await startSession({ 'a.typ': 'One\nTwo\nThree\n', 'b.typ': 'Beta\n' }, 'Alice', 'Bob')
    const { page } = alice
    if (keys === 'vim') await alice.useVim()
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': 'One\nTwo new\nThree\n', 'b.typ': 'Beta new\n' })
    await bob.open('b.typ')

    const typeAtEnd = async (text: string, more: string) => {
      await page.locator('.cm-line:not(.cm-diff-removed)').filter({ hasText: saying(text) }).click()
      await page.keyboard.press('End')
      if (keys === 'vim') await page.keyboard.press('a')
      // All at once, as undo takes typing back in parts if it paused on the way.
      await page.keyboard.insertText(more)
      if (keys === 'vim') await page.keyboard.press('Escape')
    }
    await typeAtEnd('Three', ' more')
    await expect.poll(() => shown(page)).toEqual([' One', '-Two', '-Three', '+Two new', '+Three more', ' ', '-Beta', '+Beta new', ' '])
    await typeAtEnd('Beta new', ' too')
    await expect.poll(() => alice.savedText('a.typ')).toBe('One\nTwo new\nThree more\n')
    await expect.poll(() => alice.savedText('b.typ')).toBe('Beta new too\n')
    await expect.poll(() => bob.text()).toBe('Beta new too\n')

    // The last edit first, whichever file it was in.
    const press = (key: string, vimKey: string) => page.keyboard.press(keys === 'vim' ? vimKey : key)
    await press('ControlOrMeta+z', 'u')
    await expect.poll(() => shown(page)).toEqual([' One', '-Two', '-Three', '+Two new', '+Three more', ' ', '-Beta', '+Beta new', ' '])
    await press('ControlOrMeta+z', 'u')
    await expect.poll(() => shown(page)).toEqual([' One', '-Two', '+Two new', ' Three', ' ', '-Beta', '+Beta new', ' '])
    await expect.poll(() => alice.savedText('a.typ')).toBe('One\nTwo new\nThree\n')
    await press('ControlOrMeta+Shift+Z', 'Control+r')
    await expect.poll(() => alice.savedText('a.typ')).toBe('One\nTwo new\nThree more\n')
    await expect.poll(() => alice.savedText('b.typ')).toBe('Beta new\n')
  })
}

test('new lines, joined lines and selections leave removed lines out', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\nTwo\nThree\nFour', 'b.typ': 'Beta\nGamma' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo new\nThree\nFour', 'b.typ': 'Beta new\nGamma' })

  await line(page, 'Two new').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Backspace')
  await expect.poll(() => shown(page)).toEqual(['-One', '-Two', '+OneTwo new', ' Three', ' Four', '-Beta', '+Beta new', ' Gamma'])
  await page.keyboard.press('Enter')
  await expect.poll(() => shown(page)).toEqual([' One', '-Two', '+Two new', ' Three', ' Four', '-Beta', '+Beta new', ' Gamma'])
  await page.keyboard.type('Now ')
  await expect.poll(() => shown(page)).toContain('+Now Two new')

  // At the end of the file, which has no line break of its own.
  await page.locator('.cm-line').getByText('Four', { exact: true }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Five')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One\nNow Two new\nThree\nFour\nFive')

  // From the middle of one file to the middle of the next.
  await page.locator('.cm-line').getByText('Three', { exact: true }).click()
  await page.keyboard.press('Home')
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowRight')
  await line(page, 'Beta new').click({ modifiers: ['Shift'], position: { x: 1, y: 8 } })
  await page.keyboard.press('Shift+Home')
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Delete')
  await expect.poll(() => alice.savedText('b.typ')).toBe('new\nGamma')
  await expect.poll(() => alice.savedText('a.typ')).toMatch(/^One\nNow Two new\nTh\n*$/)
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('b.typ')).toBe('Beta new\nGamma')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One\nNow Two new\nThree\nFour\nFive')
})

test('vim commands work on the lines that are there', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\nTwo\nThree\nFour\n', 'b.typ': 'Beta\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo new\nThree\nFour\n', 'b.typ': 'Beta new\n' })
  const saved = (text: string) => expect.poll(() => alice.savedText('a.typ')).toBe(text)

  await line(page, 'Two new').click()
  await page.keyboard.type('dd')
  await saved('One\nThree\nFour\n')
  await page.keyboard.type('dd')
  await saved('One\nFour\n')
  await expect(page.locator('.cm-activeLine')).toHaveText('Four')
  await page.keyboard.type('cwLast')
  await page.keyboard.press('Escape')
  await saved('One\nLast\n')
  await page.keyboard.type('oEnd')
  await page.keyboard.press('Escape')
  await saved('One\nLast\nEnd\n')
  await page.keyboard.type('yyp')
  await saved('One\nLast\nEnd\nEnd\n')
  await page.keyboard.type('uu')
  await saved('One\nLast\n')

  await page.locator('.cm-line').getByText('Beta new').click()
  await page.keyboard.type('0x')
  await page.keyboard.type('OTop')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.savedText('b.typ')).toBe('Top\neta new\n')
  await saved('One\nLast\n')
})

test("a colleague's typing moves neither the cursor nor what is folded", async ({ startSession }) => {
  const rows = Array.from({ length: 30 }, (_, i) => `Row ${i}`)
  const [alice, bob] = await startSession({ 'a.typ': `Old\n${rows.join('\n')}\nEnd` }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': `New\n${rows.join('\n')}\nEnd` })
  await bob.open('a.typ')
  await line(page, 'New').click()
  await page.keyboard.press('End')
  const fold = page.getByRole('button', { name: 'unchanged lines' })
  await expect(fold).toHaveText('28 unchanged lines')
  await bob.typeAtEndOf(1, ' from Bob')
  await expect(line(page, 'New from Bob')).toBeVisible()
  await expect(fold).toHaveText('28 unchanged lines')
  await page.keyboard.type('!')
  await expect.poll(() => alice.savedText('a.typ')).toContain('New! from Bob\n')
  await fold.click()
  await expect(fold).toHaveCount(0)
  await page.locator('.cm-line').getByText('Row 12', { exact: true }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' edited')
  await expect(line(page, 'Row 12 edited')).toBeVisible()
  await expect(fold).toHaveCount(0)
})

test("colleagues' cursors show in the changes, and yours to them", async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'One\nTwo\n', 'b.typ': 'Beta\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo new\n', 'b.typ': 'Beta new\n' })
  const names = (person: Person) => person.page.locator('.cm-colleagueName')
  await bob.open('b.typ')
  await bob.goToEndOf(1)
  await expect(names(alice)).toHaveText('Bob')
  await expect(names(bob)).toHaveCount(0)
  const lineOf = (text: string) => page.locator('.cm-line.cm-diff-added').filter({ hasText: text })
  await expect.poll(() => namesIn(lineOf('Beta new'))).toEqual(['Bob'])
  await bob.page.keyboard.press('Shift+Home')
  await expect(page.locator('.cm-colleagueText')).toHaveText('Beta new')
  // Only in the file it is in, right after what was typed.
  await line(page, 'Beta new').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expect(names(bob)).toHaveText('Alice')
  const typedTo = await bob.page.locator('.cm-line').first().evaluate((line) => {
    const range = document.createRange()
    range.selectNodeContents(line)
    return range.getBoundingClientRect().right
  })
  expect((await bob.page.locator('.cm-colleague').boundingBox())!.x + 1).toBeCloseTo(typedTo, 0)
  await line(page, 'Two new').click()
  await expect(names(bob)).toHaveCount(0)
  await bob.switchTo('a.typ')
  await expect(names(bob)).toHaveText('Alice')
  // In a file's first line, the name isn't under the header.
  await bob.goToEndOf(1)
  await expect(names(alice)).toHaveText('Bob')
  const header = await page.locator('.cm-diff-header').first().boundingBox()
  expect((await names(alice).boundingBox())!.y).toBeGreaterThanOrEqual(header!.y + header!.height)
  // The part of a selection across files that is in the one with the cursor.
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('ControlOrMeta+Shift+End')
  await expect(names(bob)).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('ControlOrMeta+Shift+Home')
  await expect(names(bob)).toHaveText('Alice')
  await expect(bob.page.locator('.cm-colleagueText, .cm-colleagueLines')).toHaveText(['One', 'Two new'])

  await alice.switchTo('b.typ')
  await expect(names(bob)).toHaveCount(0)
})

const around = (first: string, last: string) => `${first}\n${Array.from({ length: 30 }, (_, i) => `Row ${i}`).join('\n')}\n${last}`

test('changes from elsewhere in two places move neither the cursor nor what is folded between them', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': around('Old', 'Old end') }, 'Alice')
  const { page, session: { api } } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': around('New', 'New end') })
  const fold = page.getByRole('button', { name: 'unchanged lines' })
  await expect(fold).toHaveText('24 unchanged lines')
  await page.locator('.cm-line').getByText('Row 1', { exact: true }).click()
  await page.keyboard.press('End')
  expect((await page.context().request.put(`${api}/files/a.typ`, { data: around('Newer\nline', 'Newer end') })).ok()).toBe(true)
  await expect(line(page, 'Newer end')).toBeVisible()
  await expect(fold).toHaveText('24 unchanged lines')
  await page.keyboard.type('!')
  await expect.poll(() => alice.savedText('a.typ')).toBe(around('Newer\nline', 'Newer end').replace('Row 1\n', 'Row 1!\n'))
})

for (const last of ['End', 'New end']) {
  test(`lines that come right above a selection stay out of it, with ${last === 'End' ? 'no other change' : 'another change'}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'Old\nKeep\nMore\nEnd' }, 'Alice')
    const { page, session: { api } } = alice
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': 'New\nKeep\nMore\nEnd' })
    await page.locator('.cm-line').getByText('Keep', { exact: true }).click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    expect((await page.context().request.put(`${api}/files/a.typ`, { data: `New\nAbove\nKeep\nMore\n${last}` })).ok()).toBe(true)
    await expect(line(page, 'Above')).toBeVisible()
    await page.keyboard.type('Mine')
    await expect.poll(() => alice.savedText('a.typ')).toBe(`New\nAbove\nMine\nMore\n${last}`)
  })
}

test('a selection of a whole line leaves out the next one when someone else joins them', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': '' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'Alpha\nBravo\nCharlie' })
  await line(page, 'Alpha').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await bob.open('a.typ')
  await bob.page.locator('.cm-line', { hasText: 'Bravo' }).click()
  await bob.page.keyboard.press('Home')
  await bob.page.keyboard.press('Backspace')
  await expect.poll(() => shown(page)).toContain('+AlphaBravo')
  await page.keyboard.type('X')
  await expect.poll(() => alice.savedText('a.typ')).toBe('XBravo\nCharlie')
})

test('a section folds past removed headings and lines that only look like one', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '= First\n= Second\nBody\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': '= First\nBody\n```\n= Raw\n```\nMore\n= Third\n' })
  await page.locator('.cm-line').getByText('= First', { exact: true }).click()
  await page.keyboard.press('Control+Shift+BracketLeft')
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect(page.locator('.cm-line', { hasText: 'More' })).toHaveCount(0)
  await expect(page.locator('.cm-line', { hasText: '= Third' })).toBeVisible()
})

test('a section of a deleted file folds', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'old.typ': '= First\nBody\n= Second\nMore' }, 'Alice')
  const { page, session: { api } } = alice
  await alice.open('a.typ')
  expect((await page.context().request.delete(`${api}/files/old.typ`)).ok()).toBe(true)
  await page.goto(`${alice.session.page('a.typ')}?changes=old.typ`)
  await line(page, '= First', 'removed').click()
  await page.keyboard.press('Control+Shift+BracketLeft')
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect(page.locator('.cm-line', { hasText: 'Body' })).toHaveCount(0)
  await expect(line(page, 'More', 'removed')).toBeVisible()

  await alice.fileRow('a.typ').click()
  await expect(alice.content).toHaveText('A')
  await page.getByRole('tab', { name: /changes/i }).click()
  await expect(line(page, 'More', 'removed')).toBeVisible()
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect(page.locator('.cm-line', { hasText: 'Body' })).toHaveCount(0)
})

test('the cursor in an empty file stays at its start when text comes in', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'Old' }, 'Alice')
  const { page, session: { api } } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': '' })
  await line(page, 'Old', 'removed').click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('x')
  await expect.poll(() => alice.savedText('a.typ')).toBe('x')
  await page.keyboard.press('Backspace')
  await expect.poll(() => alice.savedText('a.typ')).toBe('')
  expect((await page.context().request.put(`${api}/files/a.typ`, { data: 'One\nTwo\n' })).ok()).toBe(true)
  await expect(line(page, 'Two')).toBeVisible()
  await page.keyboard.type('Mine ')
  await expect.poll(() => alice.savedText('a.typ')).toBe('Mine One\nTwo\n')
})

test('unchanged lines stay folded when a reload shows a saved older text first', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': around('Old', 'Old end'), 'main.typ': 'Main' }, 'Alice')
  const { page, session: { api } } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': around('New', 'New end') })
  await line(page, 'New end').click()
  await page.goto('about:blank')
  expect((await page.context().request.put(`${api}/files/a.typ`, { data: around('Newer', 'Newer end') })).ok()).toBe(true)
  await page.goBack()
  await expect(line(page, 'Newer')).toBeVisible()
  await expect(page.getByRole('button', { name: 'unchanged lines' })).toHaveText('24 unchanged lines')
})

test('Windows line endings, pasted lines and a rename keep working', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\r\nTwo\r\n', 'b.typ': 'Beta\n' }, 'Alice')
  const { page, session: { api } } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\r\nTwo new\r\n', 'b.typ': 'Beta new\n' })
  await line(page, 'Two new').click()
  await page.keyboard.press('End')
  await page.evaluate(() => navigator.clipboard.writeText(' pasted\nThree'))
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One\r\nTwo new pasted\r\nThree\r\n')
  await expect.poll(() => shown(page)).toEqual([' One', '-Two', '+Two new pasted', '+Three', ' ', '-Beta', '+Beta new', ' '])

  expect((await page.context().request.post(`${api}/rename`, { data: { from: 'b.typ', to: 'c.typ' } })).ok()).toBe(true)
  await expect(page.getByRole('link', { name: 'Edit file c.typ' })).toBeVisible()
  await line(page, 'Beta new').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expect(async () => expect(await alice.savedText('c.typ')).toBe('Beta new!\n')).toPass({ timeout: 20_000 })
})

test('deleting on both sides of a removed line joins the lines once', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\nTwo\nThree\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo new\nThree\n' })
  await page.locator('.cm-line').getByText('One', { exact: true }).click()
  await page.keyboard.press('End')
  await line(page, 'Two', 'removed').click({ modifiers: ['ControlOrMeta'], position: { x: 300, y: 8 } })
  await expect(page.locator('.cm-cursor')).toHaveCount(2)
  await page.keyboard.press('Delete')
  await expect.poll(() => alice.savedText('a.typ')).toBe('OneTwo new\nThree\n')
})

test('undo brings back every file an edit changed, with or without changes left', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\n', 'b.typ': 'Beta\n', 'c.typ': 'Gamma\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo\n', 'b.typ': 'New\nBeta\n', 'c.typ': 'Gamma new\n' })
  const saved = async (a: string, b: string, c: string) => {
    await expect.poll(async () => [await alice.savedText('a.typ'), await alice.savedText('b.typ'), await alice.savedText('c.typ')]).toEqual([a, b, c])
  }
  // Leaves both files as they were committed.
  await line(page, 'Two').click()
  await page.keyboard.press('Home')
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Delete')
  await saved('One\n', 'Beta\n', 'Gamma new\n')
  await line(page, 'Gamma new').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await saved('One\n', 'Beta\n', 'Gamma new!\n')
  await expect(page.getByRole('link', { name: 'Edit file' })).toHaveCount(3)
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('One\nTwo\n', 'New\nBeta\n', 'Gamma new\n')
  await page.keyboard.press('ControlOrMeta+Shift+Z')
  await saved('One\n', 'Beta\n', 'Gamma new\n')
})

for (const keys of ['normal', 'vim']) {
  test(`replacing everywhere leaves removed lines as they are, with ${keys} keys`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'title = Old\nEnd\n', 'b.typ': 'title = B\n' }, 'Alice')
    const { page } = alice
    if (keys === 'vim') await alice.useVim()
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': 'title = New\nEnd\n', 'b.typ': 'title = B new\n' })
    await line(page, 'title = New').click()
    if (keys === 'vim') {
      await page.keyboard.type(':%s/title/heading/g')
      await page.keyboard.press('Enter')
    } else {
      await page.keyboard.press('ControlOrMeta+f')
      await page.getByRole('textbox', { name: 'Find' }).fill('title')
      await page.getByRole('textbox', { name: 'Replace' }).fill('heading')
      await page.getByRole('button', { name: 'replace all' }).click()
    }
    await expect.poll(() => alice.savedText('a.typ')).toBe('heading = New\nEnd\n')
    await expect.poll(() => alice.savedText('b.typ')).toBe('heading = B new\n')
    await expect.poll(() => shown(page)).toEqual(['-title = Old', '+heading = New', ' End', ' ', '-title = B', '+heading = B new', ' '])
  })
}

test("replacing all of a file's text neither drops nor adds a line break at its end", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await openChanges(alice, { 'a.typ': 'old\n', 'b.typ': 'old', 'c.typ': 'old\n' })
  await line(page, 'old').first().click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('textbox', { name: 'Find' }).fill('old')
  await page.getByRole('textbox', { name: 'Replace' }).fill('new\\n')
  await page.getByRole('button', { name: 'replace all' }).click()
  for (const path of ['a.typ', 'c.typ']) await expect.poll(() => alice.savedText(path)).toBe('new\n\n')
  expect(await alice.savedText('b.typ')).toBe('new\n')
})

test('typing in several files changes none of them until all have connected', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'a.typ': 'Old\n', 'b.typ': 'Old\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const id = (await alice.idsOf('b.typ')).get('b.typ')!.replaceAll('-', '')
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage(async (message) => {
      if (message.toString('hex').includes(id)) await released
      server.send(message)
    })
  })
  await openChanges(alice, { 'a.typ': 'New\n', 'b.typ': 'New\n' }, { isOffline: true })
  await line(page, 'New').first().click()
  await page.keyboard.press('End')
  // The first file has connected.
  await expect(async () => {
    await page.keyboard.type('!')
    await expect(line(page, 'New!')).toHaveCount(1, { timeout: 500 })
  }).toPass()
  await page.keyboard.press('Backspace')
  await line(page, 'New').first().dblclick()
  await page.keyboard.press('ControlOrMeta+Shift+L')
  await page.keyboard.press('x')
  await expect(page.getByText('Still connecting. Try again in a moment')).toBeVisible()
  expect(await shown(page)).toEqual(['-Old', '+New', ' ', '-Old', '+New', ' '])

  release()
  await expect(async () => {
    await page.keyboard.press('x')
    expect(await shown(page)).toEqual(['-Old', '+x', ' ', '-Old', '+x', ' '])
  }).toPass()
})

test('typing before the file has connected says so', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'a.typ': 'Old\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage(async (message) => {
      await released
      ws.send(message)
    })
  })
  await openChanges(alice, { 'a.typ': 'New\n' }, { isOffline: true })
  await line(page, 'New').click()
  await page.keyboard.press('x')
  await expect(page.getByText('Still connecting. Try again in a moment')).toBeVisible()
  expect(await shown(page)).toEqual(['-Old', '+New', ' '])

  release()
  await expect(async () => {
    await line(page, 'New').click({ timeout: 1000 })
    await page.keyboard.press('End')
    await page.keyboard.press('x')
    await expect(line(page, 'Newx')).toBeVisible({ timeout: 1000 })
  }).toPass()
  await expect.poll(() => alice.savedText('a.typ')).toBe('Newx\n')
})

test('moving many lines at once moves them all, unless a removed line is in the way', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'Old\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  const pairs = (a: string, b: string) => Array.from({ length: 30 }, () => `${a}\n${b}\n`).join('')
  await openChanges(alice, { 'a.typ': pairs('pick', 'skip') })
  await line(page, 'pick').first().dblclick()
  await page.keyboard.press('ControlOrMeta+Shift+L')
  await page.keyboard.press('Alt+ArrowUp')
  await expect(page.getByText("Removed lines can't be changed")).toBeVisible()
  await page.keyboard.press('Alt+ArrowDown')
  await expect.poll(() => alice.savedText('a.typ')).toBe(pairs('skip', 'pick'))
  await page.keyboard.type('took')
  await expect.poll(() => alice.savedText('a.typ')).toBe(pairs('skip', 'took'))
  await expect.poll(() => shown(page)).toContain('-Old')
})

test('moving a line keeps it in its file', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await openChanges(alice, { 'a.typ': 'One\nTwo\n', 'b.typ': 'Three\nFour\n' })
  const said = page.getByText("Lines can't be moved to another file")
  await line(page, 'Three').click()
  await page.keyboard.press('Alt+ArrowUp')
  await expect(said).toBeVisible()
  await page.keyboard.press('Alt+ArrowDown')
  await expect.poll(() => alice.savedText('b.typ')).toBe('Four\nThree\n')
  await expect(said).toBeHidden()
  await line(page, 'Two').click()
  // Past the empty line at the end first.
  for (let i = 0; i < 2; i++) await page.keyboard.press('Alt+ArrowDown')
  await expect(said).toBeVisible()
  for (let i = 0; i < 2; i++) await page.keyboard.press('Alt+ArrowUp')
  await expect.poll(() => alice.savedText('a.typ')).toBe('Two\nOne\n')
  expect(await alice.savedText('b.typ')).toBe('Four\nThree\n')
})

test('replacing one by one skips removed lines', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'title = Old\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'title = New\n' })
  await line(page, 'title = Old', 'removed').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('textbox', { name: 'Find' }).fill('title')
  await page.getByRole('textbox', { name: 'Replace' }).fill('heading')
  const replace = page.getByRole('button', { name: 'replace', exact: true })
  for (let i = 0; i < 3; i++) await replace.click()
  await expect.poll(() => alice.savedText('a.typ')).toBe('heading = New\n')
})

for (const end of ['', '\n']) {
  test(`a paste over the end keeps its line break, in a file ${end ? 'with' : 'without'} one`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': `Old${end}` }, 'Alice')
    const { page } = alice
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': `New${end}` })
    await line(page, 'New').click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.evaluate(() => navigator.clipboard.writeText('Pasted\n'))
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(() => alice.savedText('a.typ')).toBe('Pasted\n')
  })
}

for (const end of ['', '\n']) {
  test(`a paste over all of a new file is all there is in it, in a file ${end ? 'with' : 'without'} a line break at its end`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'A' }, 'Alice')
    const { page } = alice
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await alice.open('a.typ')
    await openChanges(alice, { 'new.typ': `One\nTwo${end}` })
    await line(page, 'One').click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.evaluate(() => navigator.clipboard.writeText('Pasted\nlines\n'))
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(() => alice.savedText('new.typ')).toBe('Pasted\nlines\n')
    await expect.poll(() => shown(page)).toEqual(['+Pasted', '+lines', ' '])
  })
}

test('an escaped dollar gets no closing one', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'New\n' })
  await line(page, 'New').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' \\$5')
  await expect.poll(() => alice.savedText('a.typ')).toBe('New \\$5\n')
})

test('what undo leaves without changes can be redone', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\n', 'b.typ': 'Beta\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.insertAtEndOf(1, ' more')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One more\n')
  expect((await page.context().request.put(`${alice.session.api}/files/b.typ`, { data: 'Beta new\n' })).ok()).toBe(true)
  // Without loading the page again, which would lose what can be undone.
  await (await alice.openChanges()).getByRole('row', { name: 'a.typ' }).click()
  await line(page, 'One more').click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One\n')
  await expect(alice.page.getByRole('button', { name: 'main 1 uncommitted change, history' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+Z')
  await expect.poll(() => alice.savedText('a.typ')).toBe('One more\n')
})

test('undo keeps to the order of edits made in quick succession', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\n', 'b.typ': 'Beta\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'A\n', 'b.typ': 'B\n' })
  await line(page, 'A').click()
  await page.keyboard.press('End')
  // All in one go, so well within the time that joins edits.
  await page.locator('.cm-content').evaluate((dom) => {
    const { view } = (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile
    for (const [after, insert] of [['A', '1'], ['B', '2'], ['A1', '3']]) {
      const { doc } = view.state
      const at = doc.toString().split('\n').indexOf(after) + 1
      view.dispatch({ changes: { from: doc.line(at).to, insert }, userEvent: 'input.type' })
    }
  })
  const saved = (a: string, b: string) => expect.poll(async () => [await alice.savedText('a.typ'), await alice.savedText('b.typ')]).toEqual([a, b])
  await saved('A13\n', 'B2\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('A1\n', 'B2\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('A1\n', 'B\n')
})

test("replacing thousands of matches doesn't hold up the page", async ({ startSession }) => {
  const rows = (word: string) => Array.from({ length: 5000 }, (_, i) => `The ${word} of line ${i}`).join('\n')
  const [alice] = await startSession({ 'a.typ': `Old\n${rows('title')}\n` }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': `New\n${rows('title')}\n` })
  await line(page, 'New').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('textbox', { name: 'Find' }).fill('title')
  await page.getByRole('textbox', { name: 'Replace' }).fill('heading')
  await page.getByRole('button', { name: 'replace all' }).click()
  // The page is done at once, but the server isn't optimized in tests and takes long for this many.
  await expect.poll(() => alice.savedText('a.typ'), { timeout: 60_000 }).toBe(`New\n${rows('heading')}\n`)
})

for (const cursor of ['new', 'was']) {
  test(`replacing line breaks leaves the one between two files alone, from ${cursor}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'old', 'b.typ': 'was' }, 'Alice')
    const { page } = alice
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': 'new', 'b.typ': 'now\nlast' })
    await line(page, cursor, cursor === 'was' ? 'removed' : 'added').click()
    await page.keyboard.press('Home')
    await page.keyboard.press('ControlOrMeta+f')
    await page.getByRole('textbox', { name: 'Find' }).fill('\\n')
    await page.getByRole('textbox', { name: 'Replace' }).fill('X')
    await page.getByRole('button', { name: 'replace all' }).click()
    await expect.poll(() => alice.savedText('b.typ')).toBe('nowXlast')
    expect(await alice.savedText('a.typ')).toBe('new')
  })
}

for (const files of [{ 'a.typ': 'one\ntwo\n' }, { 'a.typ': 'one\n', 'b.typ': 'two\n' }] as Record<string, string>[]) {
  const count = Object.keys(files).length
  test(`vim commands work at every cursor in the changes, and undo as one step, in ${count} files`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
    const { page } = alice
    await alice.useVim()
    await alice.open('main.typ')
    await openChanges(alice, files)
    const saved = async () => (await Promise.all(Object.keys(files).map((path) => alice.savedText(path)))).join('')
    await line(page, 'one').click()
    for (const key of ['0', 'Control+Alt+ArrowDown', 'Control+Alt+ArrowDown', 'x', 'x']) await page.keyboard.press(key)
    await expect.poll(saved).toBe('e\no\n')
    await page.keyboard.press('u')
    await expect.poll(saved).toBe('ne\nwo\n')
    await page.keyboard.press('u')
    await expect.poll(saved).toBe('one\ntwo\n')
    await page.keyboard.press('Control+r')
    await expect.poll(saved).toBe('ne\nwo\n')

    // Undo leaves one cursor in a file.
    await page.keyboard.press('Escape')
    await line(page, 'ne').click()
    await page.keyboard.press('0')
    await line(page, 'wo').click({ modifiers: ['ControlOrMeta'], position: { x: 1, y: 8 } })
    await page.keyboard.type('cw')
    for (const typed of ['Hi', '!']) {
      await page.waitForTimeout(700)
      await page.keyboard.type(typed)
    }
    await page.keyboard.press('Escape')
    await expect.poll(saved).toBe('Hi!\nHi!\n')
    await page.keyboard.press('u')
    await expect.poll(saved).toBe('ne\nwo\n')
  })
}

test('with vim keys, a command on a removed line says why it does nothing', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'was\nLast\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'now\nLast\n' })
  const why = page.getByText("Removed lines can't be changed")
  await line(page, 'was', 'removed').click()
  await page.keyboard.press('0')
  for (const keys of ['x', 'dd']) {
    await page.keyboard.type(keys)
    await expect(why).toBeVisible()
    await page.keyboard.press('l')
    await expect(why).toHaveCount(0)
  }
  expect(await shown(page)).toEqual(['-was', '+now', ' Last', ' '])
})

test('typing at several cursors leaves out those on removed lines', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'foo was\nLast\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'foo now\nLast foo\n' })
  await line(page, 'foo now').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('ControlOrMeta+Shift+L')
  await page.keyboard.type('(ab')
  await expect.poll(() => alice.savedText('a.typ')).toBe('(ab) now\nLast (ab)\n')
  await expect.poll(() => shown(page)).toContain('-foo was')
  await page.keyboard.press('Backspace')
  await page.keyboard.type(')!')
  await expect.poll(() => alice.savedText('a.typ')).toBe('(a)! now\nLast (a)!\n')
})

const mixed = [
  { does: 'a comment leaves out a selection that ends in a removed line', select: [['rst', 'here'], ['Last', '']], press: 'Shift+Alt+A', gives: 'First\nnow here\n/* Last */\n' },
  { does: 'Tab indents every line but the removed ones', select: [['rst', 'w here'], ['ast', 'ast']], press: 'Tab', gives: '  First\n  now here\n  Last\n' },
  { does: 'typing replaces a selection right after one in a removed line', select: [['here', '\nnow'], ['\nnow', ' here\nLast']], press: 'X', gives: 'First\nX here\nLast\n' },
]
for (const { does, select, press, gives } of mixed) {
  test(`with several selections, ${does}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'First\nwas here\nLast\n' }, 'Alice')
    const { page } = alice
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': 'First\nnow here\nLast\n' })
    await line(page, 'now here').click()
    await page.locator('.cm-content').evaluate((dom, places) => {
      const { view } = (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile
      const { create, range } = view.state.selection.constructor as typeof import('@codemirror/state').EditorSelection
      const text = view.state.doc.toString().trimEnd()
      view.dispatch({ selection: create(places.map(([from, to]) => range(text.indexOf(from), to ? text.indexOf(to) : text.length))) })
    }, select)
    await page.keyboard.press(press)
    await expect.poll(() => alice.savedText('a.typ')).toBe(gives)
  })
}

for (const others of [0, 1]) {
  test(`uncommenting takes away both marks or neither, with ${others} other selections`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': '/* First\nold */\n\n/* Last */\n' }, 'Alice')
    const { page } = alice
    await alice.open('a.typ')
    await openChanges(alice, { 'a.typ': '/* First\nnew */\n\n/* Last */\n' })
    await line(page, 'new */').click()
    await page.locator('.cm-content').evaluate((dom, others) => {
      const { view } = (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile
      const { create, range } = view.state.selection.constructor as typeof import('@codemirror/state').EditorSelection
      const at = (text: string) => view.state.doc.toString().indexOf(text)
      view.dispatch({ selection: create([range(0, at('\nnew')), range(at('/* Last'), at('/* Last') + 10)].slice(0, others + 1)) })
    }, others)
    await page.keyboard.press('Shift+Alt+A')
    if (others === 0) await expect(page.getByText("Removed lines can't be changed")).toBeVisible()
    await expect.poll(() => alice.savedText('a.typ')).toBe(`/* First\nnew */\n\n${others ? 'Last' : '/* Last */'}\n`)
  })
}

test("undoing a commit's change while someone types in the changes keeps their text, and their own undo", async ({ startSession }) => {
  const notes = (first: string, last: string) => `${first}\n\nBring a pencil.\n\n${last}\n`
  const [alice, bob] = await startSession({ 'a.typ': notes('No phones.', 'Be on time.') }, 'Alice', 'Bob')
  await alice.replace('a.typ', notes('No watches.', 'Be on time.'))
  await alice.commit('Ban watches')
  await openChanges(alice, { 'a.typ': notes('No watches.', 'Be early.') })
  await line(alice.page, 'Be early.').click()
  await alice.page.keyboard.press('End')
  await alice.page.keyboard.insertText(' Please.')
  await expect.poll(() => alice.savedText('a.typ')).toBe(notes('No watches.', 'Be early. Please.'))

  await bob.page.goto(bob.session.workspacePage)
  await bob.page.getByRole('button', { name: /, history$/ }).click()
  await bob.page.getByRole('row', { name: 'Ban watches' }).click()
  await bob.page.getByRole('link', { name: 'Open changes' }).click()
  await bob.page.getByRole('article').getByRole('button', { name: 'Revert a.typ' }).click()
  await expect(line(alice.page, 'No phones.')).toBeVisible()
  expect(await alice.savedText('a.typ')).toBe(notes('No phones.', 'Be early. Please.'))

  await line(alice.page, 'Be early. Please.').click()
  await alice.page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('a.typ')).toBe(notes('No phones.', 'Be early.'))
  await alice.page.keyboard.press('ControlOrMeta+z')
  await alice.page.keyboard.press('ControlOrMeta+Shift+Z')
  await expect.poll(() => alice.savedText('a.typ')).toBe(notes('No phones.', 'Be early. Please.'))
})

test('undo in the changes and in the file goes through a revert from the gutter in order', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'One\nTwo\nThree\n', 'b.typ': 'Beta\n' }, 'Alice')
  const { page } = alice
  const saved = (a: string, b: string) => expect.poll(async () => [await alice.savedText('a.typ'), await alice.savedText('b.typ')]).toEqual([a, b])
  const undo = () => page.keyboard.press('ControlOrMeta+z')
  await alice.open('b.typ')
  await alice.typeAtEndOf(1, ' new')
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, ' more')
  await alice.typeAtEndOf(3, ' kept')
  await alice.clickMark(1)
  await page.getByRole('button', { name: 'Revert' }).click()
  await saved('One\nTwo\nThree kept\n', 'Beta new\n')

  // Right after the revert, in both files.
  await (await alice.openChanges()).getByRole('row', { name: 'a.typ' }).click()
  await line(page, 'Three kept').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await line(page, 'Beta new').click()
  await page.keyboard.press('End')
  await page.keyboard.type('?')
  await saved('One\nTwo\nThree kept!\n', 'Beta new?\n')

  await undo()
  await saved('One\nTwo\nThree kept!\n', 'Beta new\n')
  await undo()
  await saved('One\nTwo\nThree kept\n', 'Beta new\n')
  await undo()
  await saved('One more\nTwo\nThree kept\n', 'Beta new\n')
  await page.keyboard.press('ControlOrMeta+Shift+Z')
  await saved('One\nTwo\nThree kept\n', 'Beta new\n')

  // What was typed in the changes stays when a change is reverted in the file, and is undone after it.
  await line(page, 'Three kept').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await saved('One\nTwo\nThree kept!\n', 'Beta new\n')
  await page.getByRole('link', { name: 'Edit file a.typ' }).click()
  await expect.poll(() => alice.markedLines()).toEqual(['3 changed'])
  await alice.clickMark(1)
  await page.getByRole('button', { name: 'Revert' }).click()
  await saved('One\nTwo\nThree\n', 'Beta new\n')
  await alice.undo()
  await saved('One\nTwo\nThree kept!\n', 'Beta new\n')
  await alice.undo()
  await saved('One\nTwo\nThree kept\n', 'Beta new\n')
})

test('going to a line in the changes counts the lines of the file the cursor is in', async ({ startSession }) => {
  const rows = Array.from({ length: 30 }, (_, i) => `Row ${i + 2}`)
  const [alice] = await startSession({ 'a.typ': `One\n${rows.join('\n')}\nEnd\n`, 'b.typ': 'Beta\nGamma\nDelta\n', 'c.typ': 'A\nB\nC\nD\nE\nF\nG\nH\n', 'd.typ': 'First\nSecond\nThird\n', 'e.typ': 'Same\n' }, 'Alice')
  const { page } = alice
  // Not a.typ: its older text, saved in the browser, would show first, and the lines folded away would come back.
  await alice.open('e.typ')
  expect((await page.context().request.delete(`${alice.session.api}/files/d.typ`)).ok()).toBe(true)
  await openChanges(alice, { 'a.typ': `One new\n${rows.join('\n')}\nEnd new\n`, 'b.typ': 'Beta new\nGamma\nDelta\n', 'c.typ': 'E\nF\nG new\nH\n' })
  const field = page.getByRole('textbox', { name: 'Go to line' })
  const goTo = async (typed: string, text: string) => {
    await page.keyboard.press('Control+g')
    await expect(field).toBeFocused()
    await field.fill(typed)
    await page.keyboard.press('Enter')
    await expect(field).toHaveCount(0)
    await expect(page.locator('.cm-activeLine')).toHaveText(text)
  }
  await line(page, 'One', 'removed').click()
  await goTo('2', 'Row 2')
  await goTo('+1', 'Row 3')
  // Those folded away, the first of them too.
  await expect(page.locator('.cm-line').getByText('Row 5', { exact: true })).toHaveCount(0)
  await goTo('5', 'Row 5')
  await goTo('16', 'Row 16')
  await goTo('1', 'One new')

  await line(page, 'Beta new').click()
  await goTo('2', 'Gamma')
  await page.keyboard.press('Control+g')
  await expect(field).toHaveValue('2')
  await page.keyboard.press('Escape')
  await goTo('-9', 'Beta new')

  // From a removed line it is the lines around it that count, not its old number.
  await line(page, 'G', 'removed').click()
  await goTo('-1', 'F')
  await line(page, 'G', 'removed').click()
  await goTo('+1', 'G new')

  // A deleted file has only its old lines.
  await line(page, 'First', 'removed').click()
  await goTo('3', 'Third')
  await goTo('-1', 'Second')
})

test('a click right after scrolling to the top only places the cursor', async ({ startSession }) => {
  const rows = (word: string) => Array.from({ length: 60 }, (_, i) => `${word} ${i}\n`).join('')
  const [alice] = await startSession({ 'main.typ': rows('Old') }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.replaceText(rows('New'))
  await (await alice.openChanges()).getByRole('row', { name: 'main.typ', exact: true }).click()
  const buffer = page.getByRole('textbox', { name: 'Uncommitted changes', exact: true })
  await expect(buffer.getByText('Old 3', { exact: true })).toBeVisible()
  await page.mouse.move(700, 420)
  await page.mouse.wheel(0, 600)
  const scrollTop = () => buffer.evaluate((content) => content.closest('.cm-scroller')!.scrollTop)
  await expect.poll(scrollTop).toBeGreaterThan(300)
  await expect(buffer).not.toBeFocused()
  await page.waitForTimeout(500)

  // The browser tells about scrolling a frame later, so this presses the button before that.
  await buffer.evaluate((content) => {
    content.closest('.cm-scroller')!.scrollTop = 0
    const line = [...content.querySelectorAll('.cm-line')].find(({ textContent }) => textContent === 'Old 3')!
    const { left, top, height } = line.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: left + 20, clientY: top + height / 2 }
    line.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }))
    line.dispatchEvent(new MouseEvent('mouseup', at))
  })
  expect(await scrollTop()).toBe(0)
  await expect(buffer).toBeFocused()
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('')
  await expect(page.locator('.cm-activeLine')).toHaveText('Old 3')
})

test('the header says who changed how much, and commits from its menu', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'One.\n', 'notes.typ': 'Two.\n' }, 'Alice', 'Bob')
  const { page } = alice
  await bob.replace('notes.typ', 'Two!\n')
  await alice.open('main.typ')
  await openChanges(alice, { 'main.typ': 'One.\nMore.\n' })
  const header = page.locator('header').filter({ hasText: 'changed file' })
  await expect(header).toContainText('Alice and Bob')
  await expect(header).toContainText('2 changed files')
  await expect(header.getByRole('img', { name: '2 added, 1 removed' })).toBeVisible()

  await header.getByRole('button', { name: 'Commit' }).click()
  const menu = page.getByRole('dialog', { name: 'Commit' })
  await expect(menu.getByLabel('What changed')).toBeFocused()
  await menu.getByRole('checkbox', { name: 'notes.typ' }).press('Escape')
  await expect(menu).toBeHidden()

  // Going to a file leaves the menu, which would be over it.
  await header.getByRole('button', { name: 'Commit' }).click()
  await menu.getByRole('row', { name: 'notes.typ' }).click()
  await expect(menu).toBeHidden()

  await page.setViewportSize({ width: 900, height: 800 })
  const [face, count] = await Promise.all([header.locator('[aria-hidden]').first().boundingBox(), header.getByText('2 changed files').boundingBox()])
  expect(face!.x + face!.width).toBeLessThanOrEqual(count!.x)
  await expect(header.getByRole('button', { name: 'Commit' })).toBeInViewport({ ratio: 1 })
  await header.getByRole('button', { name: 'Commit' }).click()
  await menu.getByRole('checkbox', { name: 'notes.typ' }).locator('xpath=ancestor::label').click()
  await menu.getByLabel('What changed').fill('Say more')
  await menu.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(menu).toBeHidden()
  await expect(page.getByText('Committed to main')).toBeVisible()

  await bob.open('notes.typ')
  await openChanges(bob, { 'notes.typ': 'Two!\n' })
  const rest = bob.page.locator('header').filter({ hasText: '1 changed file' })
  await expect(rest).toContainText('Bob')
  await expect(rest).not.toContainText('Alice')
})

test('new line endings are not counted as changed lines', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One.\r\nTwo.\r\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await openChanges(alice, { 'main.typ': 'One.\nTwo.\nThree.\n' })
  await expect(page.locator('header').filter({ hasText: '1 changed file' }).getByRole('img', { name: '1 added, 0 removed' })).toBeVisible()
})
