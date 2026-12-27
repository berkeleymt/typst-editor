// Whatever goes to a file, commit or page is a link: the browser can open it in a new tab or copy its address.
import type { Locator, Page } from '@playwright/test'

import { expect, LOADING, Person, test } from './support/fixtures.ts'

/** Opens it in a new tab, which leaves this page as it was. */
async function openInNewTab(page: Page, target: Locator, how: Parameters<Locator['click']>[0] = { modifiers: ['ControlOrMeta'] }) {
  const before = page.url()
  const [opened] = await Promise.all([page.context().waitForEvent('page'), target.click(how)])
  await opened.waitForLoadState()
  expect(page.url()).toBe(before)
  return opened
}

const editor = (page: Page) => page.locator('.cm-content')
const file = ({ page }: Person, name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })

test('files open in a new tab from the tree, the tabs and the search', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Badger', 'notes/a b#1.typ': 'first\nWalrus here' }, 'Alice')
  const { page, session } = alice
  await alice.open('main.typ')
  await file(alice, 'notes').click()
  const row = file(alice, 'a b#1.typ')

  for (const how of [{ modifiers: ['ControlOrMeta' as const] }, { button: 'middle' as const }]) {
    const opened = await openInNewTab(page, row, how)
    await expect(opened).toHaveURL(session.page('notes/a b#1.typ'))
    await expect(editor(opened)).toContainText('Walrus here', LOADING)
    await opened.close()
  }
  await expect(page.getByRole('tab')).toHaveText([/main\.typ/])
  await expect(editor(page)).toHaveText('Badger')

  await row.click()
  await expect(editor(page)).toContainText('Walrus here')
  await expect(page.getByRole('tab')).toHaveCount(2)
  const fromTab = await openInNewTab(page, page.getByRole('tab', { name: 'main.typ' }))
  await expect(editor(fromTab)).toHaveText('Badger', LOADING)
  await fromTab.close()
  await page.getByRole('tab', { name: 'a b#1.typ' }).click({ button: 'middle' })
  await expect(page.getByRole('tab')).toHaveText([/main\.typ/])
  expect(page.context().pages()).toHaveLength(1)

  await page.getByRole('button', { name: 'Search files and text' }).click()
  await page.keyboard.type('Walrus')
  const fromSearch = await openInNewTab(page, page.getByRole('menuitem', { name: /Walrus here/ }))
  await expect(editor(fromSearch)).toContainText('Walrus here', LOADING)
  await expect(fromSearch.getByText('Ln 2, Col 1')).toBeVisible()
  await expect(fromSearch).toHaveURL(session.page('notes/a b#1.typ'))
  await page.getByRole('menuitem', { name: /Walrus here/ }).click()
  await expect(page.getByText('Ln 2, Col 1')).toBeVisible()
})

test("a file's menu copies its link and opens it in a new tab", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Badger', 'other.typ': 'Walrus' }, 'Alice')
  const { page, session } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await alice.open('main.typ')
  await file(alice, 'other.typ').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  await expect(page.getByText('Link copied')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(new URL(session.page('other.typ'), page.url()).href)
  await file(alice, 'other.typ').click({ button: 'right' })
  const opened = await openInNewTab(page, page.getByRole('menuitem', { name: 'Open in new tab' }), {})
  await expect(editor(opened)).toHaveText('Walrus', LOADING)
})

test('commits, versions and changes open in a new tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Badger' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.replaceText('Walrus')
  await alice.commit('Swap the animal')
  await alice.replaceText('Otter')

  const changes = await alice.openChanges()
  const edited = await openInNewTab(page, changes.getByRole('row', { name: 'main.typ', exact: true }).getByRole('link'))
  await expect(edited.getByRole('tab', { name: 'Uncommitted changes', selected: true })).toBeVisible(LOADING)
  await edited.close()
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: /, history$/ }).click()
  const commit = page.getByRole('dialog', { name: 'History' }).getByRole('row', { name: 'Swap the animal' })
  const opened = await openInNewTab(page, commit.getByText('Swap the animal'))
  await expect(opened.getByRole('article', { name: 'Swap the animal' })).toBeVisible(LOADING)
  // Every link there is to the same commit.
  const old = await openInNewTab(opened, file(new Person('Alice', { page: opened, network: alice.network }, alice.session), 'main.typ'))
  await expect(editor(old)).toHaveText('Walrus', LOADING)
  const now = await openInNewTab(old, old.getByRole('link', { name: 'Open current file' }))
  // With Alice's cursor in it, from the page this one came from.
  await expect(editor(now)).toContainText('Otter', LOADING)
  await now.close()
  await old.close()
  await opened.close()

  await page.getByRole('textbox', { name: 'Find a commit' }).or(page.getByRole('searchbox', { name: 'Find a commit' })).press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(commit).toBeFocused()
  await page.keyboard.press('Enter')
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(page.getByRole('article', { name: 'Swap the animal' })).toBeVisible()
})

test('a problem opens at its line, here or in a new tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Badger\n\n#missing' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const problems = await alice.openProblems(LOADING)
  const opened = await openInNewTab(page, problems.getByRole('link', { name: /unknown variable/ }))
  await expect(opened.getByText('Ln 3, Col 2')).toBeVisible(LOADING)
  await opened.close()

  // Enter follows it without loading the page again.
  await page.evaluate(() => document.documentElement.setAttribute('data-same-page', ''))
  await problems.getByRole('link', { name: /unknown variable/ }).press('Enter')
  await expect(page.getByText('Ln 3, Col 2')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-same-page')
})
