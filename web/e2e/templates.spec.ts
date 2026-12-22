import { expect, test, tick } from './support/fixtures.ts'

const FILES = {
  'handbook.typ': '#import "lib/style.typ": note\n#note[Sixteen badgers]\n',
  'poster.typ': '#import "lib/colors.typ": gold\n#text(gold)[Seven owls]\n',
  'lib/style.typ': '#import "colors.typ": gold\n#let note(body) = text(gold, body)\n',
  'lib/colors.typ': '#let gold = orange\n',
}

test('a template lists what uses it, and its empty preview offers those documents', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('lib/colors.typ')

  await page.getByRole('button', { name: 'Used by 3 files' }).click()
  const users = page.getByRole('list', { name: 'Used by' }).getByRole('button')
  await expect(users).toHaveText(['lib/style.typ', 'poster.typ', 'handbook.typthrough lib/style.typ'])
  await page.keyboard.press('Escape')

  await expect(page.getByText('colors.typ has no pages of its own')).toBeVisible({ timeout: 90_000 })
  await expect(page.getByRole('button', { name: /^Preview .*typ$/ })).toHaveText(['Preview poster.typ', 'Preview handbook.typ'])
  await page.getByRole('button', { name: 'Preview handbook.typ' }).click()
  await expect(alice.preview).toContainText('Sixteen badgers')
  await expect(page.getByText('has no pages of its own')).toBeHidden()

  // The template stays open, and the document shows edits to it.
  await alice.replaceText('#let gold = orange\n#set page(width: 1pt)\n#let unused = 1')
  await expect(alice.preview).toContainText('Sixteen badgers')

  await page.getByRole('button', { name: 'Used by 3 files' }).click()
  await users.filter({ hasText: 'poster.typ' }).click()
  await expect.poll(() => alice.text()).toContain('Seven owls')
  await expect(page.getByRole('button', { name: /^Used by/ })).toBeHidden()

  // Beside a pinned preview that fills the window, the file opened comes into view.
  await alice.open('lib/colors.typ')
  await page.getByRole('button', { name: 'Show only the preview' }).click()
  await expect(page.locator('.cm-editor')).toBeHidden()
  await page.getByRole('button', { name: 'Used by 3 files' }).click()
  await users.filter({ hasText: 'poster.typ' }).click()
  await expect.poll(() => alice.text()).toContain('Seven owls')
  await expect(page.locator('.cm-editor')).toBeVisible()
})

test('a commit that breaks another document says so first', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('lib/colors.typ')
  await alice.replaceText('#let amber = orange')
  await alice.open('poster.typ')
  await alice.replaceText('#import "lib/colors.typ": amber\n#text(amber)[Eight owls]')

  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const broken = panel.getByRole('list', { name: 'Files this breaks' }).getByRole('button')
  await panel.getByLabel('What changed').fill('Rename gold')
  // The poster is fixed in the same commit, and the handbook isn't.
  await expect(broken).toHaveText([/^handbook\.typ/, /^lib\/style\.typline 1: unresolved import/])
  await tick(panel, 'poster.typ')
  await expect(broken).toHaveText([/^handbook\.typ/, /^lib\/style\.typ/, /^poster\.typ/])

  await broken.filter({ hasText: /^handbook/ }).click()
  await expect.poll(() => alice.text()).toContain('#let note(body)')
  await alice.replaceText('#import "colors.typ": amber\n#let note(body) = text(amber, body)')
  await expect(broken).toHaveText([/^poster\.typ/])
  await tick(panel, 'poster.typ')
  await expect(broken).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Commit 3 files to main' })).toBeVisible()

  // The last check found nothing, and what was typed since isn't saved yet.
  await page.waitForTimeout(3000)
  await alice.replaceText('#let nothing = 1')
  await panel.getByRole('button', { name: /^Commit/ }).click()
  await expect(broken).toHaveText([/^handbook\.typ/])
  await expect(page.getByText('Committed to main')).toBeHidden()
  await alice.replaceText('#import "colors.typ": amber\n#let note(body) = text(amber, body)')
  await expect(broken).toHaveCount(0)

  await tick(panel, 'poster.typ')
  await panel.getByRole('button', { name: /^Commit/ }).click()
  await expect(broken).toHaveText([/^poster\.typ/])
  await expect(page.getByText('Committed to main')).toBeHidden()
  await panel.getByRole('button', { name: 'Commit anyway' }).click()
  await expect(page.getByText('Committed to main')).toBeVisible()
})
