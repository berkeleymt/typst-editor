/** The tab with every place that has some words. */
import type { Page } from '@playwright/test'

import { expect, type Person, saying, test, withoutNames } from './support/fixtures.ts'

const results = (page: Page) => page.getByRole('textbox', { name: 'Search results' })
const words = (page: Page) => page.getByRole('search').getByRole('searchbox')
const count = (page: Page) => page.getByRole('search').getByRole('status')
const openTab = (page: Page) => page.getByRole('tab', { selected: true })
const lines = async (page: Page) => (await page.locator('.cm-line').allTextContents()).map(withoutNames)
const matches = (page: Page) => page.locator('.cm-diff-match')
const more = (page: Page) => page.getByRole('button', { name: 'Show more lines' })
const fileLinks = (page: Page) => page.getByRole('link', { name: /^Open file / }).evaluateAll((all) => [...new Set(all.map((link) => link.getAttribute('aria-label')!.replace('Open file ', '')))])

async function search({ page }: Person, text: string) {
  // The page may only just be there.
  await expect(async () => {
    await page.keyboard.press('ControlOrMeta+Shift+f')
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 2000 })
  }).toPass()
  await page.keyboard.type(text)
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(count(page)).toHaveText(/match/)
  await expect(page.getByText('Loading…')).toHaveCount(0)
}

const numbered = (count: number, at: Record<number, string>) => Array.from({ length: count }, (_, i) => at[i + 1] ?? `Line ${i + 1}`).join('\n')

async function clickLine(page: Page, text: string) {
  await page.locator('.cm-line').filter({ hasText: saying(text) }).click()
}

test('results show every match with the lines around it, and more on request', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': numbered(40, { 10: 'A badger here', 30: 'Two BADGERS' }), 'b/c.typ': 'badger', 'd.typ': 'Nothing' }, 'Alice')
  const { page } = alice
  await alice.open('d.typ')
  await search(alice, 'badger')

  await expect(openTab(page)).toHaveText('badger')
  await expect(page).toHaveURL(/\?search=badger$/)
  await expect(count(page)).toHaveText('3 matches in 2 files')
  expect((await fileLinks(page)).toSorted()).toEqual(['a.typ', 'b/c.typ'])
  await expect.poll(() => lines(page)).toEqual(['Line 8', 'Line 9', 'A badger here', 'Line 11', 'Line 12', 'Line 28', 'Line 29', 'Two BADGERS', 'Line 31', 'Line 32', 'badger'])
  await expect(matches(page)).toHaveText(['badger', 'BADGER', 'badger'])
  // Above the first lines, between the two parts, and below the last.
  await expect(more(page)).toHaveCount(3)

  await more(page).nth(1).click()
  await expect(more(page)).toHaveCount(2)
  await expect.poll(async () => (await lines(page)).slice(4, 16)).toEqual(Array.from({ length: 12 }, (_, i) => `Line ${i + 12}`))
  await more(page).first().click()
  await expect(more(page)).toHaveCount(1)
  await more(page).click()
  await expect(more(page)).toHaveCount(0)
  await expect.poll(async () => (await lines(page)).length).toBe(41)

  // As it was left, also after a reload; what was opened up is of this visit.
  await alice.switchTo('d.typ')
  await page.getByRole('tab', { name: 'badger' }).click()
  await expect.poll(async () => (await lines(page)).length).toBe(41)
  await page.reload()
  await expect(more(page)).toHaveCount(3)
  await expect(count(page)).toHaveText('3 matches in 2 files')
})

test('text that was only just typed is found, and typing in the results reaches the file', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'First\nSecond\n', 'b.typ': 'Other\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await bob.open('a.typ')
  await alice.insertAtEndOf(1, ' walrus')
  await search(alice, 'walrus')
  await expect(count(page)).toHaveText('1 match in 1 file')
  await expect.poll(() => lines(page)).toEqual(['First walrus', 'Second', ''])

  await clickLine(page, 'First walrus')
  await page.keyboard.press('End')
  await page.keyboard.insertText(' and more')
  await expect.poll(() => bob.text()).toBe('First walrus and more\nSecond\n')
  // What someone else types is there too.
  await bob.insertAtEndOf(2, ' of Bob')
  await expect.poll(() => lines(page)).toEqual(['First walrus and more', 'Second of Bob', ''])
  await expect(page.getByRole('tab')).toHaveCount(2)

  // What comes this much later is a step of its own to undo.
  await page.waitForTimeout(600)
  // The list stays while the last match goes, until it is made again.
  await page.locator('.cm-line').first().dblclick({ position: { x: 5, y: 8 } })
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  // Edits less than half a second apart are undone together.
  await page.waitForTimeout(700)
  await page.keyboard.insertText('Gone')
  await expect.poll(() => lines(page)).toEqual(['Gone', 'Second of Bob', ''])
  await expect(matches(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Search again' }).click()
  await expect(page.getByText('No matches')).toBeVisible()

  await alice.switchTo('a.typ')
  await alice.undo()
  await expect.poll(() => alice.text()).toBe('First walrus and more\nSecond of Bob\n')
  // So does the same search from the palette.
  await search(alice, 'walrus')
  await expect(count(page)).toHaveText('1 match in 1 file')
  await alice.switchTo('a.typ')
  await expect.poll(() => alice.text()).toBe('First walrus and more\nSecond of Bob\n')
})

test('case and whole words can matter, and a typed search takes the place of the last', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'Badger\nx\nx\nx\nx\nbadgers\nx\nx\nx\nx\nbadger 1e3\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('3 matches in 1 file')
  await page.getByRole('button', { name: 'Match case' }).click()
  await expect(count(page)).toHaveText('2 matches in 1 file')
  await expect(matches(page)).toHaveText(['badger', 'badger'])
  await page.getByRole('button', { name: 'Whole words only' }).click()
  await expect(count(page)).toHaveText('1 match in 1 file')
  await expect(page).toHaveURL(/\?search=badger&case&word$/)
  await expect(page.getByRole('tab')).toHaveCount(2)
  await page.reload()
  await expect(matches(page)).toHaveText(['badger'])

  await words(page).fill('1e3')
  await words(page).press('Enter')
  await expect(matches(page)).toHaveText(['1e3'])
  await page.reload()
  await expect(matches(page)).toHaveText(['1e3'])
  await words(page).fill('walrus')
  await words(page).press('Enter')
  await expect(page.getByText('No matches')).toBeVisible()
})

test('edits at the edges of the results stay in their file and leave hidden lines alone', async ({ startSession }) => {
  const a = numbered(12, { 5: 'badger one' })
  const [alice] = await startSession({ 'a.typ': a, 'b.typ': 'badger two' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await search(alice, 'badger')
  await expect.poll(() => lines(page)).toEqual(['Line 3', 'Line 4', 'badger one', 'Line 6', 'Line 7', 'badger two'])

  // Lines can't move into what isn't shown, or another file.
  await clickLine(page, 'Line 7')
  await page.keyboard.press('Alt+ArrowDown')
  await expect(page.getByText(/^Lines can't be moved/)).toBeVisible()
  await clickLine(page, 'badger one')
  await page.keyboard.press('Alt+ArrowDown')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a.replace('badger one\nLine 6', 'Line 6\nbadger one'))
  await page.keyboard.press('Alt+ArrowUp')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a)

  // At the end of the file's last shown line, and of the last file.
  await clickLine(page, 'Line 7')
  await page.keyboard.press('End')
  await page.keyboard.insertText('\nafter')
  await clickLine(page, 'badger two')
  await page.keyboard.press('End')
  await alice.paste('\nend\n')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a.replace('Line 7', 'Line 7\nafter'))
  await expect.poll(() => alice.savedText('b.typ')).toBe('badger two\nend\n')
  await alice.undo()
  await expect.poll(() => alice.savedText('b.typ')).toBe('badger two')

  // One cursor in each file.
  await clickLine(page, 'badger one')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+Control+ArrowRight')
  await page.keyboard.press('ControlOrMeta+d')
  await page.keyboard.insertText('otter')
  await expect.poll(() => alice.savedText('b.typ')).toBe('otter two')
  await expect.poll(() => alice.savedText('a.typ')).toContain('\notter one\n')
  await alice.undo()
  await expect.poll(() => alice.savedText('b.typ')).toBe('badger two')
  await expect.poll(() => alice.savedText('a.typ')).toContain('\nbadger one\n')
})

test('vim commands work in the results', async ({ startSession }) => {
  const a = numbered(12, { 5: 'badger one' })
  const [alice] = await startSession({ 'a.typ': a, 'b.typ': 'badger two\nlast\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await search(alice, 'badger')
  await clickLine(page, 'Line 7')
  await page.keyboard.type('dd')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a.replace('Line 7\n', ''))
  await page.keyboard.type('u')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a)
  await clickLine(page, 'badger two')
  await page.keyboard.type('Oabove')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.savedText('b.typ')).toBe('above\nbadger two\nlast\n')
  await expect.poll(() => alice.savedText('a.typ')).toBe(a)
})

test('results follow a renamed file, and are made again after a commit', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'badger\n', 'b.typ': 'badger\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await search(alice, 'badger')
  await expect.poll(async () => (await fileLinks(page)).toSorted()).toEqual(['a.typ', 'b.typ'])
  await bob.rename('a.typ', 'z.typ')
  await expect.poll(async () => (await fileLinks(page)).toSorted()).toEqual(['b.typ', 'z.typ'])
  await expect.poll(() => lines(page)).toEqual(['badger', '', 'badger', ''])
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.insertText('otter')
  await expect.poll(() => bob.savedText('z.typ')).toBe('otter\n')
  await expect(count(page)).toHaveText('2 matches in 2 files')
  await bob.commit('Rename it')
  await expect(count(page)).toHaveText('1 match in 1 file')
  await expect.poll(() => fileLinks(page)).toEqual(['b.typ'])
})

test('the same search from the palette leaves the one with other options as it was', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': numbered(20, { 10: 'A badger here' }) }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await search(alice, 'badger')
  await page.getByRole('button', { name: 'Match case' }).click()
  await expect(page).toHaveURL(/&case$/)
  await expect.poll(async () => (await lines(page)).length).toBe(5)
  await more(page).first().click()
  await expect.poll(async () => (await lines(page)).length).toBe(12)
  await search(alice, 'badger')
  await expect(page).toHaveURL(/\?search=badger$/)
  await expect.poll(async () => (await lines(page)).length).toBe(5)
  await page.getByRole('button', { name: 'Match case' }).click()
  await expect.poll(async () => (await lines(page)).length).toBe(12)
})

test('results that are not on screen follow a renamed file too', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'badger\n'.repeat(200), 'b.typ': 'badger\n', 'c.typ': 'Nothing\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('c.typ')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('201 matches in 2 files')
  await expect.poll(() => fileLinks(page)).toEqual(['a.typ'])
  // Past the first matches.
  await bob.rename('b.typ', 'y.typ')
  await expect(alice.fileRow('y.typ')).toBeVisible()
  // In a tab behind another.
  await alice.switchTo('c.typ')
  await alice.goOffline()
  await alice.seesOffline()
  await bob.rename('a.typ', 'z.typ')
  await alice.goOnline()
  await expect(alice.fileRow('z.typ')).toBeVisible()
  await page.getByRole('tab', { name: 'badger' }).click()
  await expect.poll(() => fileLinks(page)).toEqual(['z.typ'])
  await expect.poll(async () => (await lines(page))[0]).toBe('badger')
  await page.getByRole('button', { name: 'Show more', exact: true }).click()
  await expect(async () => {
    await page.locator('.cm-scroller').evaluate((scroller) => scroller.scrollTo(0, scroller.scrollHeight))
    expect(await fileLinks(page)).toContain('y.typ')
  }).toPass()
})

test('text in other encodings can be read in the results, and a name can have a line break', async ({ startSession }) => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('A badger in 中文\r\nNext', 'utf16le')])
  const [alice] = await startSession({ 'a.csv': Buffer.from('badger,caf\xe9\n', 'latin1'), 'b.txt': utf16, 'c\nd.typ': 'badger too', 'e.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('e.typ')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('3 matches in 3 files')
  await expect.poll(async () => (await lines(page)).toSorted()).toEqual(['', 'A badger in 中文', 'Next', 'badger too', 'badger,café'])
  await clickLine(page, 'badger,café')
  await page.keyboard.type('x')
  await expect(page.getByText("This can't be changed")).toBeVisible()
  await page.getByRole('textbox', { name: 'Replace with' }).fill('otter')
  await page.getByRole('button', { name: 'Replace all' }).click()
  await expect(page.getByText('Replaced 1 match', { exact: true })).toBeVisible()
})

test('without editing, and at an older commit, results can only be read', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'badger\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, ' again badger')
  await alice.commit('Say it twice')
  await alice.chooseFromMore('Stop editing')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('2 matches in 1 file')
  await clickLine(page, 'badger again badger')
  await page.keyboard.type('x')
  await expect(page.getByText('Press Edit to make changes')).toBeVisible()
  await expect.poll(() => lines(page)).toEqual(['badger again badger', ''])

  const { workspace } = alice.session
  const log = await (await page.context().request.get(`/api/w/${workspace}/main`)).json()
  await page.goto(`${new URL(page.url()).pathname}?search=badger&commit=${log.commit}`)
  await expect(results(page)).toBeVisible()
  await expect(openTab(page)).toContainText(log.commit.slice(0, 7))
  await clickLine(page, 'badger again badger')
  await page.keyboard.type('x')
  await expect(page.getByText("Commits can't be edited")).toBeVisible()
  await page.getByRole('link', { name: 'Open file a.typ' }).first().click()
  await expect(page).toHaveURL(new RegExp(`a\\.typ\\?commit=${log.commit}$`))
  // Following a link in the results keeps them.
  await expect(page.getByRole('tab', { name: 'badger' })).toHaveCount(1)
})

test('many matches are shown a part at a time', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'badger\n'.repeat(150), 'b.typ': numbered(600, Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i * 6 + 1, 'badger']))), 'c.typ': 'badger' }, 'Alice')
  const { page } = alice
  await alice.open('c.typ')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('251 matches in 3 files')
  await expect(page.getByText('Showing the first 200 matches')).toBeVisible()
  await results(page).press('ControlOrMeta+End')
  await expect(page.locator('.cm-line').last()).toHaveText('Line 297')
  await page.getByRole('button', { name: 'Show more', exact: true }).click()
  await expect(page.getByText('Showing the first')).toHaveCount(0)
  await results(page).press('ControlOrMeta+End')
  await expect(page.locator('.cm-line').last()).toHaveText('badger')
})

test('replacing changes every match in every file, also those not shown, as one step', async ({ startSession }) => {
  const many = 'badger\n'.repeat(250)
  const hidden = numbered(20, { 3: 'A Badger and a badger' })
  const [alice, bob] = await startSession({ 'a.typ': many, 'b.typ': hidden, 'c.typ': 'Nothing' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('c.typ')
  await bob.open('b.typ')
  await search(alice, 'badger')
  await expect(page.getByText('Showing the first 200 matches')).toBeVisible()
  await expect(page.getByText('b.typ', { exact: true })).toHaveCount(1)
  await page.getByRole('textbox', { name: 'Replace with' }).fill('otter')
  await page.getByRole('button', { name: 'Replace all' }).click()
  await expect(page.getByText('Replaced 252 matches')).toBeVisible()
  await expect.poll(() => bob.savedText('a.typ')).toBe('otter\n'.repeat(250))
  await expect.poll(() => bob.savedText('b.typ')).toBe(hidden.replace('A Badger and a badger', 'A otter and a otter'))

  await results(page).click()
  await alice.undo()
  await expect.poll(() => bob.savedText('a.typ')).toBe(many)
  await expect.poll(() => bob.savedText('b.typ')).toBe(hidden)
})

test('replacing in one file includes hidden matches, and is undone without what was typed before', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'badger\n'.repeat(250), 'b.typ': 'Nothing' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('b.typ')
  await bob.open('a.typ')
  await search(alice, 'badger')
  await page.getByRole('textbox', { name: 'Replace with' }).fill('otter')
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('Home')
  await page.keyboard.insertText('My ')
  await page.getByRole('button', { name: 'Replace all' }).click()
  await expect(page.getByText('Replaced 250 matches')).toBeVisible()
  await expect.poll(() => bob.savedText('a.typ')).toBe(`My ${'otter\n'.repeat(250)}`)
  await results(page).click()
  await alice.undo()
  await expect.poll(() => bob.savedText('a.typ')).toBe(`My ${'badger\n'.repeat(250)}`)
})

test('replacing leaves files that can only be read, and says so', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'badger', 'b.csv': Buffer.from('badger,caf\xe9\n', 'latin1') }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await search(alice, 'badger')
  await expect(count(page)).toHaveText('2 matches in 2 files')
  await expect.poll(async () => (await lines(page)).toSorted()).toEqual(['', 'badger', 'badger,café'])
  await page.getByRole('button', { name: 'b.csv', exact: true, expanded: true }).click()
  await page.getByRole('textbox', { name: 'Replace with' }).fill('otter')
  await page.getByRole('button', { name: 'Replace all' }).click()
  await expect(page.getByText('Replaced 1 match', { exact: true })).toBeVisible()
  await expect(page.getByText("Not in b.csv, which can't be changed here.")).toBeVisible()
  await expect.poll(() => bob.savedText('a.typ')).toBe('otter')
  await page.getByRole('button', { name: 'b.csv', exact: true, expanded: false }).click()
  await expect.poll(async () => (await lines(page)).toSorted()).toEqual(['', 'badger,café', 'otter'])
})

test("a colleague's cursor shows in the results while its line does", async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': numbered(20, { 5: 'A badger' }), 'b.typ': 'badger', 'c.typ': 'Nothing' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('c.typ')
  await search(alice, 'badger')
  const names = page.locator('.cm-ySelectionInfo')
  await bob.open('a.typ')
  await bob.goToEndOf(15)
  await bob.type('!')
  await expect.poll(() => alice.savedText('a.typ')).toContain('Line 15!')
  await expect(names).toHaveCount(0)
  await more(page).last().click()
  await expect(page.locator('.cm-line').filter({ hasText: 'Line 15!' }).locator('.cm-ySelectionInfo')).toHaveText('Bob')
  await bob.switchTo('b.typ')
  await bob.goToEndOf(1)
  await expect(page.locator('.cm-line').filter({ hasText: /^badger/ }).locator('.cm-ySelectionInfo')).toHaveText('Bob')
  await expect(names).toHaveCount(1)

  await clickLine(page, 'A badger')
  await bob.switchTo('a.typ')
  await expect(bob.page.locator('.cm-ySelectionInfo')).toHaveText('Alice')
  // It goes with the file once that has no match.
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.type('None')
  await expect.poll(() => bob.savedText('a.typ')).toContain('None')
  await page.getByRole('button', { name: 'Search again' }).click()
  await expect.poll(() => fileLinks(page)).toEqual(['b.typ'])
  await expect(bob.page.locator('.cm-ySelectionInfo')).toHaveCount(0)
})

test('a conflict can only be settled from the results when all of it is shown', async ({ startSession }) => {
  const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join('\n')
  const conflict = (mine: string) => `<<<<<<< This session\n${mine}\n=======\nA badger\n>>>>>>> Before\n`
  const [alice] = await startSession({ 'a.typ': 'Text\n', 'b.typ': 'Text\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.replace('a.typ', conflict(`A badger\n${long}\nA badger`))
  await alice.replace('b.typ', conflict('No badger'))
  await search(alice, 'badger')

  const other = page.getByRole('group', { name: 'Conflict, other version' })
  await expect(more(page).first()).toBeVisible()
  await expect(other).toHaveCount(1)
  await other.getByRole('button', { name: 'Use this' }).click()
  await expect(other).toHaveCount(0)
  await expect.poll(() => alice.savedText('b.typ')).toBe('A badger\n')
  expect(await alice.savedText('a.typ')).toBe(conflict(`A badger\n${long}\nA badger`))
})
