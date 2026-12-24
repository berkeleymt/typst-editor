/** Settling a file that changed both here and on main. */
import { type Keyed, withKeys } from '../src/lib/clashes.ts'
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
  await expect.poll(() => alice.savedText('other.typ')).toBeNull()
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
  await expect.poll(() => alice.savedText('other.typ')).toBeNull()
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

test('Resolve is the main button until something can be committed, and a commit says what is left', async ({ startSession, server }, info) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' here')
  await expectText([alice], 'main.typ', 'Main here')
  server.push(repo, { 'main.typ': 'Main pushed' })

  const resolve = page.getByRole('button', { name: 'Resolve conflict', exact: true })
  await expect(resolve).toHaveCount(1)
  await expect(page.getByRole('button', { name: /^Commit/ })).toHaveCount(0)
  const dialog = page.getByRole('dialog')
  await page.keyboard.press('Control+s')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Later' }).click()

  // The list of changes offers the same.
  const panel = await alice.openChanges()
  await expect(panel.getByRole('button', { name: 'Resolve conflict' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('stuck.png') })
  await page.keyboard.press('Escape')

  // Another file can go in without it.
  await alice.replace('other.typ', 'Other here')
  await expect(resolve).toHaveCount(0)
  await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('1 file. 1 more still to commit.')).toBeVisible()
  expect(server.read(repo, 'main.typ')).toBe('Main pushed')

  await alice.openChanges()
  await panel.getByRole('button', { name: 'Resolve conflict' }).click()
  await expect(panel).toBeHidden()
  await dialog.getByRole('region', { name: 'This session' }).getByRole('button', { name: 'Use this' }).click()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText("You're done: everything here is on main.")).toBeVisible()
  await expect(panel).toBeHidden()
  await page.screenshot({ path: info.outputPath('done.png') })
  expect(server.read(repo, 'main.typ')).toBe('Main here')
})

test('a choice never moves to another conflict with the same texts', () => {
  const file = (mine_version: string, theirs_version: string, ...places: [number, number][]) => ({
    mine_version,
    theirs_version,
    parts: places.map(([at, theirs_at]) => ({ kind: 'clash' as const, mine: 'mine', theirs: 'theirs', at, theirs_at })),
  })
  const keysOf = ({ parts }: Keyed) => parts.map((p) => p.kind === 'clash' && p.key)
  const before = withKeys(file('m1', 't1', [1, 1], [5, 5]))
  const [first, second] = keysOf(before)
  expect(first).not.toBe(second)
  expect(keysOf(withKeys(file('m1', 't1', [1, 1], [5, 5]), before))).toEqual([first, second])
  // Four lines more above put the first where the second was.
  expect(keysOf(withKeys(file('m2', 't1', [5, 1], [9, 5]), before))).toEqual([first, second])
  expect(keysOf(withKeys(file('m1', 't2', [1, 5], [5, 9]), before))).toEqual([first, second])
  // A push settled the first, and the second is where it was.
  expect(keysOf(withKeys(file('m1', 't2', [5, 1]), before))).toEqual([second])
  // A push settled the only one, and made another elsewhere.
  const only = withKeys(file('m1', 't1', [1, 1]))
  expect(keysOf(withKeys(file('m1', 't2', [5, 1]), only))).not.toEqual(keysOf(only))
  expect(keysOf(withKeys(file('m2', 't2', [1, 1]), only))).not.toEqual(keysOf(only))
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

test("a colleague's edits elsewhere in the file keep the picks made so far, and are kept too", async ({ startSession, server }) => {
  const people = await startSession({ 'main.typ': lines() }, 'Alice', 'Bob')
  const [alice, bob] = people
  const { repo } = alice.session
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(5, ' from here')
  await expectText(people, 'main.typ', lines([5, 'line 5 from here']))
  server.push(repo, { 'main.typ': lines([5, 'line 5 pushed'], [20, 'line 20 pushed']) })

  await alice.page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = alice.page.getByRole('dialog')
  await dialog.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' }).click()

  // What main changed elsewhere in the file is here before the conflict is settled.
  // Above the conflict, so that it moves down a line, and below it.
  await bob.typeAtEndOf(1, '\nline from Bob')
  await bob.typeAtEndOf(11, ' from Bob')
  const typed = lines([1, 'line 1\nline from Bob'], [5, 'line 5 from here'], [10, 'line 10 from Bob'], [20, 'line 20 pushed'])
  await expect.poll(() => bob.savedText('main.typ')).toBe(typed)
  await expect(dialog.getByRole('textbox', { name: 'Same in both' }).first()).toContainText('line from Bob')
  // Below it they are folded, again after each change that comes in.
  await expect(async () => {
    const fold = dialog.getByRole('button', { name: /lines that aren't in conflict/ })
    if (await fold.isVisible()) await fold.click({ timeout: 1000 })
    await expect(dialog.getByRole('textbox', { name: 'Same in both' }).last()).toContainText('line 10 from Bob', { timeout: 1000 })
  }).toPass()
  await expect(dialog.getByText('1 of 1 picked')).toBeVisible()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)

  const settled = lines([1, 'line 1\nline from Bob'], [5, 'line 5 pushed'], [10, 'line 10 from Bob'], [20, 'line 20 pushed'])
  await expectText(people, 'main.typ', settled)
  await expect(bob.page.getByRole('button', { name: 'Resolve' })).toHaveCount(0)
  await bob.commit('Settle')
  expect(server.read(repo, 'main.typ')).toBe(settled)
})

test('a pick is dropped when a colleague changes the lines it is about', async ({ startSession, server }) => {
  const people = await startSession({ 'main.typ': lines() }, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(2, ' from here')
  await alice.typeAtEndOf(18, ' from here')
  await expectText(people, 'main.typ', lines([2, 'line 2 from here'], [18, 'line 18 from here']))
  server.push(alice.session.repo, { 'main.typ': lines([2, 'line 2 pushed'], [18, 'line 18 pushed']) })

  await alice.page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = alice.page.getByRole('dialog')
  await dialog.getByRole('button', { name: "Use all of main's" }).click()
  await expect(dialog.getByText('2 of 2 picked')).toBeVisible()
  await bob.typeAtEndOf(2, ' and Bob')

  const first = dialog.getByRole('group', { name: 'Conflict 1 of 2' })
  await expect(first.getByRole('textbox', { name: "This session's version" })).toHaveText('line 2 from here and Bob')
  await expect(dialog.getByText('1 of 2 picked')).toBeVisible()
  await expect(first.getByRole('button', { name: 'Use this', pressed: true })).toHaveCount(0)
})

test('a pick stays off a conflict with the same texts that a push makes elsewhere', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': lines([2, 'same'], [18, 'same']) }, 'Alice')
  const { repo } = alice.session
  await alice.replace('main.typ', lines([2, 'mine'], [18, 'mine']))
  await alice.open('main.typ')
  server.push(repo, { 'main.typ': lines([2, 'pushed'], [18, 'same']) })

  await alice.page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = alice.page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Keep both' }).click()
  await expect(dialog.getByText('1 of 1 picked')).toBeVisible()
  server.push(repo, { 'main.typ': lines([2, 'same'], [18, 'pushed']) })
  await expect(dialog.getByText('0 of 1 picked')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Settle this file' })).toBeDisabled()
})

test('a conflict in a renamed file is settled once, under its new name', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'draft.typ': lines() }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.rename('draft.typ', 'final.typ')
  await alice.open('final.typ')
  await alice.typeAtEndOf(2, ' from here')
  await expectText([alice], 'final.typ', lines([2, 'line 2 from here']))
  server.push(repo, { 'draft.typ': lines([2, 'line 2 pushed']) })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog', { name: 'final.typ changed in both places' })
  await dialog.getByRole('button', { name: 'Keep both' }).click()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  const settled = lines([2, 'line 2 from here\nline 2 pushed'])
  await expectText([alice], 'final.typ', settled)
  await alice.commit('Settle')
  expect(server.list(repo)).toEqual(['final.typ'])
  expect(server.read(repo, 'final.typ')).toBe(settled)
})

test('a folder here can replace a file pushed under its name', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('forms/waiver.typ', 'Waiver')
  await alice.open('main.typ')
  server.push(repo, { forms: 'A file' })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  const mine = dialog.getByRole('region', { name: 'This session' })
  await expect(mine).toContainText('A folder with this name.')
  await expect(dialog.getByRole('region', { name: 'On main' })).toContainText('A file')
  await mine.getByRole('button', { name: 'Use this' }).click()
  await dialog.getByRole('button', { name: 'Settle this file' }).click()
  await expect(dialog).toHaveCount(0)
  await alice.commit('Keep the folder')
  expect(server.list(repo)).toEqual(['forms/waiver.typ', 'main.typ'])
})

test('a file here never replaces a folder pushed under its name, and renaming it keeps both', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('notes', 'Mine')
  await alice.open('main.typ')
  server.push(repo, { 'notes/outside.typ': 'Outside' })

  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('To keep your file too, close this and rename it.')).toBeVisible()
  await expect(dialog.getByRole('region', { name: 'On main' }).getByRole('button', { name: 'Use this' })).toBeVisible()
  await expect(dialog.getByRole('region', { name: 'This session' }).getByRole('button', { name: 'Use this' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Later' }).click()
  await alice.rename('notes', 'notes.typ')
  await expect(page.getByRole('button', { name: 'Resolve' })).toHaveCount(0)
  await alice.commit('Keep both')
  expect(server.list(repo)).toEqual(['main.typ', 'notes.typ', 'notes/outside.typ'])
  expect(server.read(repo, 'notes.typ')).toBe('Mine')
})

test('a commit that meets a conflicting push changes nothing, and names the file', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' here')
  await expectText([alice], 'main.typ', 'Main here')
  await page.route('**/commit', async (route) => {
    server.push(repo, { 'main.typ': 'Main pushed' })
    await route.continue()
  })

  const panel = await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(panel.getByRole('alert').last()).toHaveText(/^Nothing was committed\. .*: main\.typ\.$/)
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeDisabled()
  expect(server.read(repo, 'main.typ')).toBe('Main pushed')
  await expect(panel.getByRole('button', { name: 'Resolve' })).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe('Main here')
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
