/** A tab comes back as it was left: the cursor, the row at the top and what is folded. */
import type { Page } from '@playwright/test'

import { expect, test } from './support/fixtures.ts'

const LINES = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}`)
const LONG = ['= Folded', 'hidden', '= Rest', ...LINES].join('\n')
const editor = (page: Page) => page.locator('.cm-content')
const activeLine = (page: Page) => page.locator('.cm-activeLine')
const folds = (page: Page) => page.locator('.cm-foldPlaceholder')

/** The line at the top edge of the editor. */
const topLine = (page: Page) =>
  page.locator('.cm-scroller').first().evaluate((scroller) => {
    const { top } = scroller.getBoundingClientRect()
    return [...scroller.querySelectorAll('.cm-line')].find((line) => line.getBoundingClientRect().bottom > top + 2)?.textContent
  })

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
  await expect(page.getByRole('link', { name: 'Back to now' })).toBeVisible()
  await expect.poll(() => topLine(page)).toBe('= Folded')
  await scrollTo(page, 'Line 50')
  await page.getByRole('tab').first().click()
  await expect(page.getByRole('link', { name: 'Back to now' })).toHaveCount(0)
  await expect.poll(() => topLine(page)).toBe('Line 100')
  await page.getByRole('tab').last().click()
  await expect.poll(() => topLine(page)).toBe('Line 50')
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
  await expect(page.getByRole('link', { name: 'Back to now' })).toBeVisible()
  await scrollTo(page, 'Line 50')
  await alice.fileRow('long.typ').dblclick()
  await page.goto(`${session.page('long.typ')}?line=103`)
  await expect(activeLine(page)).toHaveText('Line 100')
  await page.getByRole('tab').last().click()
  await expect(page.getByRole('link', { name: 'Back to now' })).toBeVisible()
  await expect.poll(() => topLine(page)).toBe('Line 50')
})
