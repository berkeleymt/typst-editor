/** Files, commits and the uncommitted changes in one row of tabs, and the workspace at the commit of the open one. */
import type { Page } from '@playwright/test'

import { expect, LOADING, type Person, test } from './support/fixtures.ts'

const tabs = (page: Page) => page.getByRole('tab')
const editor = (page: Page) => page.locator('.cm-content')
const openCurrent = (page: Page) => page.getByRole('link', { name: 'Open current file' })

async function openCommit({ page }: Person, summary: string) {
  await page.getByRole('button', { name: /, history$/ }).click()
  await page.getByRole('dialog', { name: 'History' }).getByRole('row', { name: summary }).click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(page.getByRole('article', { name: summary })).toBeVisible()
}

test('whatever is opened next takes over the one passing tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B', 'c.typ': 'C' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.fileRow('b.typ').click()
  await expect(tabs(page)).toHaveText([/a\.typ/, /b\.typ/])
  await openCommit(alice, 'Change a.typ, b.typ, c.typ')
  await expect(tabs(page)).toHaveText([/a\.typ/, /Change a\.typ/])
  const panel = await alice.openChanges()
  await panel.getByRole('row', { name: 'a.typ', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(tabs(page)).toHaveText([/a\.typ/, /Uncommitted changes/])
  await alice.fileRow('c.typ').click()
  await expect(tabs(page)).toHaveText([/a\.typ/, /c\.typ/])

  // One that stays goes before it, and the same thing never has two.
  await tabs(page).last().dblclick()
  await alice.fileRow('b.typ').click()
  await alice.fileRow('a.typ').click()
  await expect(tabs(page)).toHaveText([/a\.typ/, /c\.typ/, /b\.typ/])
  await page.reload()
  await expect(editor(page)).toHaveText('A!')
  await expect(tabs(page)).toHaveText([/a\.typ/, /c\.typ/, /b\.typ/])
  await alice.fileRow('b.typ').dblclick()
  await openCommit(alice, 'Change a.typ, b.typ, c.typ')
  await expect(tabs(page)).toHaveText([/a\.typ/, /c\.typ/, /b\.typ/, /Change a\.typ/])
})

test('tabs saved with the passing one apart from the others are all still there', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B', 'c.typ': 'C' }, 'Alice')
  const { page, session } = alice
  const saved = (path: string) => ({ id: `tab-${path}`, address: { commit: 'now', show: { kind: 'file', path } }, view: { kind: 'new' } })
  const tabList = { kept: [saved('a.typ'), saved('b.typ')], passing: saved('c.typ'), active: 'tab-b.typ' }
  await page.addInitScript(([key, value]) => {
    if (sessionStorage.getItem('was-updated')) return
    sessionStorage.setItem('was-updated', '')
    sessionStorage.setItem(key, value)
  }, [`typst-editor:tab-list:${session.workspace}`, JSON.stringify(tabList)] as const)
  await page.goto(session.page('b.typ'))
  await expect(editor(page)).toHaveText('B')
  await expect(tabs(page)).toHaveText([/a\.typ/, /b\.typ/, /c\.typ/])
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await expect(editor(page)).toHaveText('B')
  await expect(tabs(page)).toHaveText([/a\.typ/, /b\.typ/, /c\.typ/])
  // The passing one is still the one that goes.
  await openCommit(alice, 'Change a.typ, b.typ, c.typ')
  await expect(tabs(page)).toHaveText([/a\.typ/, /b\.typ/, /Change a\.typ/])
})

test('typing in the changes or following a link in them keeps their tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  const openChanges = async () => {
    const panel = await alice.openChanges()
    await panel.getByRole('row', { name: 'a.typ', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('textbox', { name: 'Uncommitted changes' })).toBeVisible()
  }
  await openChanges()
  await page.getByRole('link', { name: 'Edit file a.typ' }).click()
  await alice.fileRow('b.typ').click()
  await expect(tabs(page)).toHaveText([/a\.typ/, /Uncommitted changes/, /b\.typ/])

  await page.getByRole('button', { name: 'Close Uncommitted changes' }).click()
  await openChanges()
  const line = page.locator('.cm-line.cm-diff-added')
  await expect(async () => {
    await line.click()
    await page.keyboard.press('End')
    await page.keyboard.type('?')
    await expect(line).toHaveText(/\?/, { timeout: 500 })
  }).toPass()
  await alice.fileRow('b.typ').click()
  await expect(tabs(page)).toHaveText([/a\.typ/, /Uncommitted changes/, /b\.typ/])
})

test("the files, search and preview are those of the open tab's commit", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Sixteen badgers', 'old.typ': 'Walrus' }, 'Alice')
  const { page, preview } = alice
  await alice.replace('main.typ', 'Forty otters')
  await alice.remove('old.typ')
  await alice.commit('Swap the animals')
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await expect(alice.fileRow('old.typ')).toHaveCount(0)

  await openCommit(alice, 'Change main.typ, old.typ')
  await expect(preview).toContainText('badgers', LOADING)
  // One header says which commit it is, of the changes and of a file.
  const bar = page.getByRole('status').filter({ hasText: 'Change main.typ, old.typ' })
  await expect(page.getByRole('article')).toBeVisible()
  await expect(openCurrent(page)).toHaveCount(0)
  await expect(bar).toHaveCount(0)
  // Committing is still about what isn't committed now.
  await expect(page.getByRole('button', { name: /Change main\.typ, old\.typ 1 uncommitted change, history$/ })).toBeVisible()
  await alice.fileRow('old.typ').click()
  await expect(editor(page)).toHaveText('Walrus')
  await expect(tabs(page)).toHaveText([/main\.typ/, /old\.typ [0-9a-f]{7}/])
  await expect(bar).toBeVisible()
  // Nothing is called that now.
  await expect(openCurrent(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Search files and text' }).click()
  await page.keyboard.type('badgers')
  await page.getByRole('menuitem', { name: /Sixteen badgers/ }).click()
  await expect(editor(page)).toHaveText('Sixteen badgers')
  await expect(tabs(page)).toHaveText([/main\.typ/, /main\.typ [0-9a-f]{7}/])

  // Each tab brings its own commit along.
  await tabs(page).first().click()
  await expect(editor(page)).toHaveText('Forty otters!')
  await expect(openCurrent(page)).toHaveCount(0)
  await expect(alice.fileRow('old.typ')).toHaveCount(0)
  await expect(preview).toContainText('otters!', LOADING)
  await tabs(page).last().click()
  await expect(alice.fileRow('old.typ')).toBeVisible()
  await page.getByRole('button', { name: /^Close main\.typ [0-9a-f]{7}/ }).click()
  await expect(editor(page)).toHaveText('Forty otters!')
  await expect(alice.fileRow('old.typ')).toHaveCount(0)
})

test('pressing a tab puts the cursor in what it shows', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.fileRow('a.typ').dblclick()
  await openCommit(alice, 'Change a.typ, b.typ')
  await alice.fileRow('a.typ').dblclick()
  // Again once each is loaded, when it shows before the button is let go.
  for (const [tab, isReadOnly] of [[0, false], [1, true], [0, false], [1, true], [0, false]] as const) {
    await tabs(page).nth(tab).click()
    await expect(tabs(page).nth(tab)).toHaveAttribute('aria-selected', 'true')
    await expect(openCurrent(page)).toHaveCount(isReadOnly ? 1 : 0)
    await expect(editor(page)).toBeFocused()
  }
})

test('pressing the open tab renames the file whose name is being typed', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  await alice.open('a.typ')
  await alice.chooseForFile('b.typ', 'Rename')
  await alice.page.keyboard.type('c')
  await tabs(alice.page).click()
  await expect(alice.fileRow('c.typ')).toBeVisible()
  await expect(alice.fileRow('b.typ')).toHaveCount(0)
})

test('a tab closed while its file is being renamed stays closed', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/rename', async (route) => {
    await released
    await route.continue()
  })
  await alice.open('a.typ')
  await alice.fileRow('a.typ').dblclick()
  await alice.fileRow('b.typ').click()
  await alice.chooseForFile('b.typ', 'Rename')
  await page.keyboard.type('c')
  await page.getByRole('button', { name: 'Close b.typ' }).click()
  await expect(tabs(page)).toHaveText([/a\.typ/])
  await expect(page).toHaveURL(/a\.typ/)
  const renamed = page.waitForResponse('**/rename')
  release()
  await renamed
  await expect(alice.fileRow('c.typ')).toBeVisible()
  await page.waitForTimeout(500)
  await expect(tabs(page)).toHaveText([/a\.typ/])
  await expect(page).toHaveURL(/a\.typ/)
})

test('an old file leads to the current one, and closing the last tab leaves the current files', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Walrus', 'old.typ': 'Old' }, 'Alice')
  const { page, session } = alice
  await alice.replace('main.typ', 'Otter')
  await alice.remove('old.typ')
  await alice.commit('Swap the animal')
  await openCommit(alice, 'Change main.typ, old.typ')
  const commit = new URL(page.url()).searchParams.get('commit')!
  await alice.fileRow('main.typ').click()
  await expect(editor(page)).toHaveText('Walrus')
  await openCurrent(page).click()
  await expect(editor(page)).toHaveText('Otter')
  await expect(openCurrent(page)).toHaveCount(0)

  // Opened by its link, a commit can be the only tab.
  await page.goto(`${session.page('')}?commit=${commit}`)
  await expect(page.getByRole('article')).toBeVisible()
  await page.getByRole('button', { name: 'Close main.typ', exact: true }).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(alice.fileRow('old.typ')).toBeVisible()
  await page.getByRole('button', { name: /^Close / }).click()
  await expect(page.getByText('No file open')).toBeVisible()
  await expect(alice.fileRow('old.typ')).toHaveCount(0)
  await alice.fileRow('main.typ').click()
  await expect(editor(page)).toHaveText('Otter')

  // No tabs show around a commit that isn't there.
  await page.goto(`${session.page('main.typ')}?commit=${'0'.repeat(40)}`)
  await page.getByRole('link', { name: 'Open current files' }).click()
  await expect(editor(page)).toHaveText('Otter')
})

test('a commit opens by the start of its id, in one tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page, session } = alice
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  const { id } = entries[0]
  await page.goto(`${session.workspacePage}?commit=${id.slice(0, 8)}`)
  await expect(page.getByRole('article', { name: 'Change main.typ' })).toBeVisible()
  await expect.poll(() => new URL(page.url()).searchParams.get('commit')).toBe(id)
  await page.goto(`${session.page('main.typ')}?commit=${id.slice(0, 8)}`)
  await expect(editor(page)).toHaveText('Main')
  await expect(page).toHaveURL(`${session.page('main.typ')}?commit=${id}`)
  await page.goto(`${session.workspacePage}/?changes&commit=${id}`)
  await expect(page.getByRole('article', { name: 'Change main.typ' })).toBeVisible()
  await expect(tabs(page)).toHaveCount(2)
})

test('the start of an id that looks like a number opens its commit', async ({ startSession }) => {
  const [{ page, session }] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  for (const start of ['3e03688', '12345678']) {
    // No commit can be made to have such an id.
    await page.route(`**/log/${start}`, (route) => route.fulfill({ json: entries[0] }))
    await page.goto(`${session.workspacePage}?commit=${start}`)
    await expect.poll(() => new URL(page.url()).searchParams.get('commit')).toBe(entries[0].id)
    await expect(page.getByRole('article', { name: 'Change main.typ' })).toBeVisible()
  }
})

test("the uncommitted changes' address asks someone who isn't editing to press Edit", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page, session } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.chooseFromMore('Stop editing')
  await page.goto(`${session.workspacePage}/?changes`)
  await expect(tabs(page)).toHaveText([/main\.typ/, /Uncommitted changes/])
  await page.getByText('Press Edit to see the uncommitted changes.').waitFor()
  await page.getByRole('button', { name: 'Edit', exact: true }).last().click()
  await expect(page.getByRole('textbox', { name: 'Uncommitted changes' })).toContainText('Main!')
})

test('a renamed file keeps its tab, and takes over the tab of a file it replaces', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'A', 'b.typ': 'B', 'c.typ': 'C' }, 'Alice', 'Bob')
  const { page } = alice
  await bob.open('c.typ')
  await alice.open('a.typ')
  for (const name of ['a.typ', 'b.typ', 'c.typ']) await alice.fileRow(name).dblclick()
  await expect(tabs(page)).toHaveText([/a\.typ/, /b\.typ/, /c\.typ/])
  // While another tab is open.
  await bob.rename('a.typ', 'first.typ')
  await expect(tabs(page)).toHaveText([/first\.typ/, /b\.typ/, /c\.typ/])
  await bob.remove('b.typ')
  await bob.rename('first.typ', 'b.typ')
  await expect(tabs(page)).toHaveText([/b\.typ/, /c\.typ/])
  await tabs(page).first().click()
  await expect(editor(page)).toHaveText('A')
})

test('the first file in a commit is as close to its header as the others', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openCommit(alice, 'Change a.typ, b.typ')
  const gapBelow = async (path: string, words: string) => {
    const header = await page.locator('.cm-diff-header').filter({ hasText: path }).boundingBox()
    const line = await page.locator('.cm-line').getByText(words, { exact: true }).boundingBox()
    return line!.y - header!.y - header!.height
  }
  await expect(page.locator('.cm-line').getByText('B', { exact: true })).toBeVisible()
  expect(await gapBelow('a.typ', 'A')).toBeCloseTo(await gapBelow('b.typ', 'B'), 1)
})

test("a commit's buttons are all in sight in a narrow pane", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openCommit(alice, 'Change a.typ')
  await page.setViewportSize({ width: 960, height: 800 })
  const article = page.getByRole('article')
  await expect.poll(async () => (await article.boundingBox())!.width).toBeLessThan(200)
  await expect(article.getByRole('button', { name: 'More actions' }).first()).toBeInViewport({ ratio: 1 })
})

test("a tab's name has the color of the file's change until that is undone", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'A', 'b.typ': 'B' }, 'Alice')
  const { page } = alice
  const colorOf = (name: string) => tabs(page).getByText(name, { exact: true }).evaluate((el) => getComputedStyle(el).color)
  await alice.open('b.typ')
  await tabs(page).last().dblclick()
  await alice.open('a.typ')
  await alice.insertAtEndOf(1, '!')
  const mark = alice.fileRow('a.typ').getByRole('img', { name: 'changed', exact: true })
  await expect(mark).toBeVisible()
  const changed = await mark.evaluate((el) => getComputedStyle(el).color)
  await expect.poll(() => colorOf('a.typ')).toBe(changed)
  expect(await colorOf('b.typ')).not.toBe(changed)

  await page.keyboard.press('ControlOrMeta+z')
  await expect(mark).toBeHidden()
  await expect.poll(() => colorOf('a.typ')).not.toBe(changed)
})
