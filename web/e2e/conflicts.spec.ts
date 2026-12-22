/** Settling a file that changed both here and on main. */
import { expect, expectText, test } from './support/fixtures.ts'

const lines = (...changed: [number, string][]) => {
  const all = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  for (const [number, text] of changed) all[number - 1] = text
  return all.join('\n')
}

test('each part of a conflict is settled by itself, and both sides can be edited', async ({ startSession, server }, info) => {
  const [alice] = await startSession({ 'main.typ': lines() }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(2, ' from here')
  await alice.typeAtEndOf(18, ' from here')
  await alice.typeAtEndOf(10, ' only here')
  await expectText([alice], 'main.typ', lines([2, 'line 2 from here'], [10, 'line 10 only here'], [18, 'line 18 from here']))
  server.push(repo, { 'main.typ': lines([2, 'line 2 pushed'], [18, 'line 18 pushed'], [20, 'line 20 only pushed']) })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  const first = dialog.getByRole('group', { name: 'Conflict 1 of 2' })
  const second = dialog.getByRole('group', { name: 'Conflict 2 of 2' })
  const settle = dialog.getByRole('button', { name: 'Settle this file' })
  await expect(settle).toBeDisabled()

  await first.getByRole('textbox', { name: "main's version" }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' and fixed')
  await first.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' }).click()

  // Closing it loses nothing.
  await dialog.getByRole('button', { name: 'Later' }).click()
  await page.getByRole('button', { name: 'Resolve' }).click()
  await expect(first.getByRole('textbox', { name: "main's version" })).toHaveText('line 2 pushed and fixed')
  await expect(dialog.getByText('1 of 2 picked')).toBeVisible()

  // Nor does another push that leaves this part alone.
  server.push(repo, { 'main.typ': lines([2, 'line 2 pushed'], [18, 'line 18 pushed again'], [20, 'line 20 only pushed']) })
  await expect(second.getByRole('textbox', { name: "main's version" })).toHaveText('line 18 pushed again')
  await expect(first.getByRole('textbox', { name: "main's version" })).toHaveText('line 2 pushed and fixed')

  await second.getByRole('button', { name: 'Keep both' }).click()
  await page.screenshot({ path: info.outputPath('conflict.png') })
  await settle.click()
  await expect(dialog).toHaveCount(0)
  const settled = lines([2, 'line 2 pushed and fixed'], [10, 'line 10 only here'], [18, 'line 18 from here\nline 18 pushed again'], [20, 'line 20 only pushed'])
  await expectText([alice], 'main.typ', settled)
  await alice.commit('Settle')
  expect(server.read(repo, 'main.typ')).toBe(settled)
})

test('a file deleted here and changed on main is settled by picking a side', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const row = page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'other.typ' })
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  server.push(alice.session.repo, { 'other.typ': 'Other pushed' })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('region', { name: 'This session' })).toContainText('Deleted.')
  await expect(dialog.getByRole('button', { name: 'Keep both' })).toHaveCount(0)
  await dialog.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' }).click()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => alice.savedText('other.typ')).toBe('Other pushed')
})
