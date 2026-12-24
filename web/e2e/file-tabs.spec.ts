/** A file's own tab, which is the same editor as the changes and search results with one file in it. */
import { expect, test } from './support/fixtures.ts'

test('a file has its own text and line numbers, no header, and marks beside what changed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\n', 'empty.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(2, '\nNew')
  const text = page.getByRole('textbox', { name: 'main.typ' })
  await expect(text.locator('.cm-line')).toHaveText(['One', 'Two', 'New', 'Three', ''])
  await expect(page.locator('.cm-diff-numbers .cm-gutterElement').filter({ visible: true })).toHaveText(['1', '2', '3', '4', '5'])
  await expect(page.locator('.cm-diff-header')).toHaveCount(0)
  await expect(page.locator('.cm-changeGutter .cm-change-added')).toHaveCount(1)
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\nTwo\nNew\nThree\n')

  await alice.fileRow('empty.typ').click()
  const empty = page.getByRole('textbox', { name: 'empty.typ' })
  await expect(empty.locator('.cm-line')).toHaveCount(1)
  await empty.click()
  await page.keyboard.type('First')
  await expect.poll(() => alice.savedText('empty.typ')).toBe('First')
})

test('a file at an old commit can be read and copied from, and not changed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Old one\r\nOld two\r\n' }, 'Alice')
  const { page, session } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await alice.open('main.typ')
  await alice.replace('main.typ', 'New\n')
  await page.goto(`${session.page('main.typ')}?commit=${entries[0].id}`)
  const text = page.getByRole('textbox', { name: 'main.typ' })
  await expect(text.locator('.cm-line')).toHaveText(['Old one', 'Old two', ''])

  await text.getByText('Old two').click()
  await page.keyboard.type('x')
  await expect(page.getByText('This is an older version, so it can only be read')).toBeVisible()
  for (const key of ['Enter', 'Backspace', 'ControlOrMeta+x', 'ControlOrMeta+z']) await page.keyboard.press(key)
  await expect(text.locator('.cm-line')).toHaveText(['Old one', 'Old two', ''])

  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+c')
  await page.getByRole('link', { name: 'Back to now' }).click()
  await expect(text.locator('.cm-line')).toHaveText(['New', ''])
  await text.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Old one\nOld two\n')
})

test('what is typed in a file and in the changes is undone in either', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.insertAtEndOf(1, ' more')
  await expect.poll(() => alice.savedText('main.typ')).toBe('One more\n')
  await (await alice.openChanges()).getByRole('row', { name: 'main.typ', exact: true }).click()
  const changes = page.getByRole('textbox', { name: 'Uncommitted changes' })
  await changes.getByText('One more').click()
  await page.keyboard.press('End')
  await page.waitForTimeout(700)
  await page.keyboard.insertText(' still')
  await expect.poll(() => alice.savedText('main.typ')).toBe('One more still\n')
  await alice.fileRow('main.typ').click()
  await page.getByRole('textbox', { name: 'main.typ' }).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('main.typ')).toBe('One more\n')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\n')
})
