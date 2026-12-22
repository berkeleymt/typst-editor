import { expect, test } from './support/fixtures.ts'

const LONG = 'invitations/a-letter-to-every-school-that-came-last-year.typ'

const FILES = {
  'handbook.typ': '#import "lib/style.typ": note\n#note[Sixteen badgers]\n',
  'poster.typ': '#import "lib/colors.typ": gold\n#text(gold)[Seven owls]\n',
  'lib/style.typ': '#import "colors.typ": gold\n#let note(body) = text(gold, body)\n',
  'lib/colors.typ': '#let gold = orange\n',
}

test('a template lists what uses it, and its empty preview offers those documents', async ({ startSession }) => {
  const [alice] = await startSession({ ...FILES, [LONG]: '#import "/lib/colors.typ": gold\n#text(gold)[Two herons]\n' }, 'Alice')
  const { page } = alice
  await alice.open('lib/colors.typ')

  await page.getByRole('button', { name: 'Used by 4 files' }).click()
  const users = page.getByRole('list', { name: 'Used by' }).getByRole('button')
  await expect(users).toHaveText([LONG, 'lib/style.typ', 'poster.typ', 'handbook.typthrough lib/style.typ'])
  await page.keyboard.press('Escape')

  await expect(page.getByText('colors.typ has no pages of its own')).toBeVisible({ timeout: 90_000 })
  const offered = page.getByRole('button', { name: /^Preview .*typ$/ })
  await expect(offered).toHaveText([`Preview ${LONG}`, 'Preview poster.typ', 'Preview handbook.typ'])
  const source = (await page.locator('.cm-editor').boundingBox())!
  for (const button of await offered.all()) {
    const box = (await button.boundingBox())!
    expect(box.x).toBeGreaterThan(source.x + source.width)
    expect(box.x + box.width).toBeLessThan(page.viewportSize()!.width)
  }
  await page.getByRole('button', { name: 'Preview handbook.typ' }).click()
  await expect(alice.preview).toContainText('Sixteen badgers')
  await expect(page.getByText('has no pages of its own')).toBeHidden()

  // The template stays open, and the document shows edits to it.
  await alice.replaceText('#let gold = orange\n#set page(width: 1pt)\n#let unused = 1')
  await expect(alice.preview).toContainText('Sixteen badgers')

  await page.getByRole('button', { name: 'Used by 4 files' }).click()
  await users.filter({ hasText: 'poster.typ' }).click()
  await expect.poll(() => alice.text()).toContain('Seven owls')
  await expect(page.getByRole('button', { name: /^Used by/ })).toBeHidden()

  // Beside a pinned preview that fills the window, the file opened comes into view.
  await alice.open('lib/colors.typ')
  await page.getByRole('button', { name: 'Show only the preview' }).click()
  await expect(page.locator('.cm-editor')).toBeHidden()
  await page.getByRole('button', { name: 'Used by 4 files' }).click()
  await users.filter({ hasText: 'poster.typ' }).click()
  await expect.poll(() => alice.text()).toContain('Seven owls')
  await expect(page.locator('.cm-editor')).toBeVisible()
})
