import { expect, test, tick } from './support/fixtures.ts'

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
  const users = page.getByRole('list', { name: 'Used by' }).getByRole('link')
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

test('a commit that breaks another document says so first', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('lib/colors.typ')
  await alice.replaceText('#let amber = orange')
  await alice.open('poster.typ')
  await alice.replaceText('#import "lib/colors.typ": amber\n#text(amber)[Eight owls]')

  const panel = await alice.openChanges()
  const warning = panel.getByRole('button', { name: /won’t compile$/ })
  const errors = panel.getByRole('list', { name: 'Errors this causes' }).getByRole('link')
  await panel.getByLabel('What changed').fill('Rename gold')
  // The poster is fixed in the same commit, and the handbook isn't.
  await expect(warning).toHaveText('2 files won’t compile')
  await expect(errors).toHaveCount(0)
  await warning.click()
  await expect(errors).toHaveText([/^unresolved import.*lib\/style\.typ:1Also stops handbook\.typ$/])
  await tick(panel, 'poster.typ')
  await expect(warning).toHaveText('3 files won’t compile')
  await expect(errors).toHaveText([/lib\/style\.typ:1/, /poster\.typ:1$/])

  // An error opens its line, also in the file that is open already.
  await errors.filter({ hasText: /poster\.typ:1$/ }).click()
  await expect(panel).toBeHidden()
  await alice.openChanges()
  await warning.click()
  await errors.filter({ hasText: 'lib/style.typ' }).click()
  await expect(panel).toBeHidden()
  await expect.poll(() => alice.text()).toContain('#let note(body)')
  await alice.replaceText('#import "colors.typ": amber\n#let note(body) = text(amber, body)')
  await alice.openChanges()
  await expect(warning).toHaveText('1 file won’t compile')
  await tick(panel, 'poster.typ')
  await expect(warning).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Commit 3 files to main' })).toBeVisible()

  // What was just typed isn't saved yet, and closing the list doesn't hide what stops the commit.
  await page.keyboard.press('Escape')
  await alice.replaceText('#let nothing = 1')
  await alice.openChanges()
  await panel.getByRole('button', { name: /^Commit/ }).click()
  await page.keyboard.press('Escape')
  await expect(warning).toHaveText('1 file won’t compile')
  await expect(page.getByText('Committed to main')).toBeHidden()
  await page.keyboard.press('Escape')
  await alice.replaceText('#import "colors.typ": amber\n#let note(body) = text(amber, body)')
  await expect.poll(() => alice.savedText('lib/style.typ')).toContain('amber, body')

  await alice.openChanges()
  await tick(panel, 'poster.typ')
  // The warning from before is there until the files are checked again, and a commit stops at a new one.
  await warning.click()
  await expect(errors).toHaveText([/poster\.typ:1$/])
  await expect(warning).toHaveText('1 file won’t compile')
  await expect(panel.getByRole('button', { name: 'Commit anyway' })).toBeVisible()
  await panel.getByLabel('What changed').press('ControlOrMeta+Enter')
  await expect(page.getByText('Committed to main')).toBeVisible()
})
