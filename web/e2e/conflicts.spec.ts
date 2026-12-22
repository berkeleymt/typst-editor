/** Settling a file that changed both here and on main. */
import { withKeys } from '../src/lib/clashes.ts'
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

  await first.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Edit' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' and fixed')
  await first.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' }).click()

  // The result follows an edit made after picking.
  const result = first.getByRole('region', { name: 'Result' })
  await expect(result.locator('.cm-content')).toHaveText('line 2 pushed and fixed')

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
  await expect(second.getByRole('region', { name: 'Result' }).locator('.cm-line')).toHaveText(['line 18 from here', 'line 18 pushed again'])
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
  await alice.fileRow('other.typ').click({ button: 'right' })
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

test('a side picked for a whole file is asked for again once the file changed on main', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.fileRow('other.typ').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  server.push(alice.session.repo, { 'other.typ': 'Other pushed' })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  const settle = dialog.getByRole('button', { name: 'Settle this file' })
  await dialog.getByRole('region', { name: 'This session' }).getByRole('button', { name: 'Use this' }).click()
  await expect(settle).toBeEnabled()
  server.push(alice.session.repo, { 'other.typ': 'Other pushed again' })
  await expect(dialog.getByRole('region', { name: 'On main' })).toContainText('Other pushed again')
  await expect(settle).toBeDisabled()
})

test('a choice never moves to another conflict with the same texts', () => {
  const clash = (at: number, theirs = 'theirs') => ({ kind: 'clash' as const, mine: 'mine', theirs, at })
  const keysOf = (version: string, ...clashes: ReturnType<typeof clash>[]) => withKeys(clashes, version).map((p) => p.kind === 'clash' && p.key)
  const [first, second] = keysOf('v1', clash(1), clash(5))
  expect(first).not.toBe(second)
  expect(keysOf('v1', clash(1), clash(5))).toEqual([first, second])
  expect(keysOf('v1', clash(1, 'changed'), clash(5))).not.toContain(first)
  // The first is gone, and there is one with its texts elsewhere.
  expect(keysOf('v1', clash(5))).toEqual([second])
  // Four lines more above put the first where the second was.
  expect(keysOf('v2', clash(5), clash(9))).not.toContain(second)
})

test('a file named like a built-in property can be settled', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', constructor: 'Text' }, 'Alice')
  const { page } = alice
  await alice.open('constructor')
  await alice.typeAtEndOf(1, ' here')
  await expectText([alice], 'constructor', 'Text here')
  server.push(alice.session.repo, { constructor: 'Text pushed' })
  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' }).click()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  await expectText([alice], 'constructor', 'Text pushed')
})

test('the result tells a kept blank line from lines that go away', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\n' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('main.typ', '\nTwo\n')
  await alice.open('main.typ')
  server.push(repo, { 'main.typ': 'One pushed\nTwo\n' })
  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  const mine = dialog.getByRole('region', { name: 'This session' }).getByRole('button', { name: 'Use this' })
  const result = dialog.getByRole('region', { name: 'Result' })
  await mine.click()
  await expect(result).toContainText('What the file will say')
  await expect(result.locator('.cm-line')).toHaveCount(1)
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => alice.savedText('main.typ')).toBe('\nTwo\n')

  await alice.commit('Blank')
  await alice.replace('main.typ', 'Two\n')
  server.push(repo, { 'main.typ': 'Three\nTwo\n' })
  await page.getByRole('button', { name: 'Resolve' }).click()
  await mine.click()
  await expect(result).toHaveText('These lines will be gone from the file.')
})
