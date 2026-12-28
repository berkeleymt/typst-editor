// The app's own tabs decide what is shown. The address follows the active one, and links, Back and Forward lead to tabs.
import type { Page } from '@playwright/test'

import { canType, expect, LOADING, type Person, test } from './support/fixtures.ts'

const LONG = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}`).join('\n')
const tabs = (page: Page) => page.getByRole('tab')
const place = (page: Page, line: number) => page.getByText(`Ln ${line}, Col 1`, { exact: true })
/** The cursor is on this line of `LONG`, and the editor has scrolled to it, which is a frame after the cursor moved. */
async function seesLine(page: Page, line: number) {
  await expect(place(page, line)).toBeVisible()
  await expect(page.locator('.cm-line', { hasText: new RegExp(`^Line ${line}$`) })).toBeInViewport()
}
const scroller = (page: Page) => page.locator('.cm-scroller').first()
const scrolled = (page: Page) => scroller(page).evaluate((el) => el.scrollTop)

/** The active tab, counting from 0. */
const seesActive = (page: Page, index: number) => expect(tabs(page).nth(index)).toHaveAttribute('aria-selected', 'true')

async function runCommand({ page }: Person, title: string) {
  await page.keyboard.press('ControlOrMeta+Shift+p')
  await page.keyboard.type(title)
  await page.getByRole('menuitem', { name: title }).click()
}
async function goToLine({ page }: Person, line: number) {
  await expect.poll(() => canType(page)).toBe(true)
  await page.locator('.cm-content').focus()
  await page.keyboard.press('Control+g')
  await page.keyboard.type(`${line}`)
  await page.keyboard.press('Enter')
  await expect(place(page, line)).toBeVisible()
}

/** Opens `main.typ` twice: at line 40 in the first tab, and at line 250 in the second. Gives how far each is scrolled. */
async function openTwice(alice: Person) {
  const { page } = alice
  await alice.open('main.typ')
  await goToLine(alice, 40)
  await runCommand(alice, 'Open this in another tab')
  await expect(tabs(page)).toHaveText([/main\.typ/, /main\.typ/])
  await seesActive(page, 1)
  // It starts where the first one is.
  await expect(place(page, 40)).toBeVisible()
  await goToLine(alice, 250)
  await seesLine(page, 250)
  const second = await scrolled(page)
  await tabs(page).nth(0).click()
  await seesActive(page, 0)
  await seesLine(page, 40)
  const first = await scrolled(page)
  expect(second - first).toBeGreaterThan(1000)
  return [first, second]
}

async function seesTab(page: Page, index: number, line: number, top: number) {
  await seesActive(page, index)
  await expect(place(page, line)).toBeVisible()
  // It comes back to the row at the top, which can have been partly out of sight.
  await expect.poll(async () => Math.abs((await scrolled(page)) - top)).toBeLessThan(21)
}

test('one file is open in two tabs, each with its own cursor and scroll, also after a reload', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': LONG }, 'Alice')
  const { page, session } = alice
  const [first, second] = await openTwice(alice)
  const url = page.url()
  expect(url).toContain(session.page('main.typ'))

  await tabs(page).nth(1).click()
  await seesTab(page, 1, 250, second)
  expect(page.url()).toBe(url)

  await page.reload()
  await alice.content.waitFor(LOADING)
  await expect(tabs(page)).toHaveCount(2)
  await seesTab(page, 1, 250, second)
  await tabs(page).nth(0).click()
  await seesTab(page, 0, 40, first)

  // Both are the same text, and closing one leaves the other.
  await expect.poll(() => canType(page)).toBe(true)
  await alice.content.focus()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expect(alice.content).toContainText('Line 40!')
  await tabs(page).nth(1).click()
  await seesActive(page, 1)
  await page.getByRole('button', { name: /^Close main\.typ/ }).nth(1).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(alice.content).toContainText('Line 40!')
})

test('Back and Forward go through the tabs, also between two with the same file', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': LONG, 'other.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  const [first, second] = await openTwice(alice)
  await tabs(page).nth(1).click()
  await seesTab(page, 1, 250, second)
  await alice.fileRow('other.typ').click()
  await expect(alice.content).toHaveText('Other')
  await expect(page).toHaveURL(session.page('other.typ'))

  await page.goBack()
  await expect(page).toHaveURL(session.page('main.typ'))
  await seesTab(page, 1, 250, second)
  await page.goBack()
  await seesTab(page, 0, 40, first)
  await page.goForward()
  await seesTab(page, 1, 250, second)
  await page.goForward()
  await expect(alice.content).toHaveText('Other')

  // A step whose tab was closed opens what it showed again.
  await page.getByRole('button', { name: /^Close other\.typ/ }).click()
  await seesTab(page, 1, 250, second)
  await page.goBack()
  await expect(alice.content).toHaveText('Other')
  await expect(page).toHaveURL(session.page('other.typ'))
})

test('Back leads to a tab whose file has a new name since', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  await alice.open('other.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.fileRow('main.typ').click()
  await expect(alice.content).toHaveText('Main')
  await alice.chooseForFile('other.typ', 'Rename')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('renamed.typ')
  await page.keyboard.press('Enter')
  await expect(tabs(page)).toHaveText([/renamed\.typ/, /main\.typ/])

  await page.goBack()
  await expect(alice.content).toHaveText('Other!')
  await expect(page).toHaveURL(session.page('renamed.typ'))
  await expect(tabs(page)).toHaveCount(2)
})

test('Back still goes there if the open file is renamed while that loads', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page, session } = alice
  await alice.open('other.typ')
  await alice.typeAtEndOf(1, '!')
  const commit = await alice.commitIfChanged('Add a mark')
  const old = `${session.page('other.typ')}?commit=${commit}`
  await page.goto(old)
  await expect(page.getByText('Other!').first()).toBeVisible(LOADING)
  await alice.switchTo('main.typ')
  // So that the commit has to load again.
  await page.reload()
  await expect(alice.content).toHaveText('Main', LOADING)

  const files = `**/history/${commit}/files`
  let answer = () => {}
  const answered = new Promise<void>((resolve) => (answer = resolve))
  await page.route(files, async (route) => {
    await answered
    await route.continue()
  })
  const asked = page.waitForRequest(files)
  await page.evaluate(() => window.history.back())
  await asked
  await bob.rename('main.typ', 'renamed.typ')
  await expect(tabs(page).filter({ hasText: 'renamed.typ' })).toBeVisible()
  answer()
  await expect(page).toHaveURL(old)
  await expect(tabs(page).and(page.locator('[aria-selected=true]'))).toHaveText(/other\.typ/)
})

test('a link goes to the tab that shows it, or opens one', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': LONG, 'other.typ': 'Other' }, 'Alice')
  const { page, session } = alice
  await openTwice(alice)
  // As from outside: the page loads again, and nothing says which tab.
  await page.goto(session.link('other.typ'))
  await expect(alice.content).toHaveText('Other', LOADING)
  await expect(tabs(page)).toHaveText([/main\.typ/, /main\.typ/, /other\.typ/])
  await page.goto(session.link('main.typ'))
  await expect(alice.content).toContainText('Line 40', LOADING)
  await expect(tabs(page)).toHaveCount(3)
  await seesActive(page, 0)

  // The workspace by itself shows what was open last.
  await tabs(page).nth(2).click()
  await expect(alice.content).toHaveText('Other')
  await page.goto(session.link())
  await expect(alice.content).toHaveText('Other', LOADING)
  await seesActive(page, 2)
  await expect(page).toHaveURL(session.page('other.typ'))
})

test('going back to where you were goes to the right one of two tabs with the same file', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': LONG, 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await openTwice(alice)
  await tabs(page).nth(1).click()
  await seesActive(page, 1)
  await expect(place(page, 250)).toBeVisible()
  await alice.fileRow('other.typ').click()
  await expect(alice.content).toHaveText('Other')
  await seesActive(page, 2)

  await page.keyboard.press('ControlOrMeta+Alt+-')
  // The tree goes to a file's first tab, so the jump list alone knows of the second.
  await seesActive(page, 1)
  await expect(place(page, 250)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Alt+-')
  await seesActive(page, 0)
  await expect(place(page, 40)).toBeVisible()
})

test('coming back from a commit to the other tab with the same file is a jump too', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': LONG }, 'Alice')
  const { page } = alice
  await openTwice(alice)
  await page.getByRole('button', { name: /, history$/ }).click()
  await page.getByRole('row', { name: 'Change main.typ' }).click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(page.getByRole('article')).toBeVisible()
  await tabs(page).nth(1).click()
  await seesActive(page, 1)
  await expect(place(page, 250)).toBeVisible()

  await page.keyboard.press('ControlOrMeta+Alt+-')
  await seesActive(page, 0)
  await expect(place(page, 40)).toBeVisible()
})

test(':tabe opens a file in one more tab', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await expect.poll(() => canType(page)).toBe(true)
  await alice.content.focus()
  await page.keyboard.type(':tabe other.typ')
  await page.keyboard.press('Enter')
  await expect(alice.content).toHaveText('Other')
  await expect(tabs(page)).toHaveText([/main\.typ/, /other\.typ/])
  await expect.poll(() => canType(page)).toBe(true)
  await alice.content.focus()
  await page.keyboard.type(':tabe')
  await page.keyboard.press('Enter')
  await expect(tabs(page)).toHaveText([/main\.typ/, /other\.typ/, /other\.typ/])
  await seesActive(page, 2)
})
