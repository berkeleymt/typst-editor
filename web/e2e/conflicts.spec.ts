/** Settling a file that changed both here and on main. */
import { partsOf, settledText } from '../src/lib/clashes.ts'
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

const clashesIn = (base: string, mine: string, theirs: string) => partsOf(base, mine, theirs).filter((p) => p.kind === 'clash')

test('a line only one side changed is kept, though it touches a conflict', () => {
  const parts = partsOf('Heading\nCaption\n', 'My heading\nCaption\n', 'Their heading\nNew caption\n')
  const [clash, ...others] = parts.filter((p) => p.kind === 'clash')
  expect(others).toEqual([])
  expect(settledText(parts, { [clash.key]: { pick: 'mine' } })).toBe('My heading\nNew caption\n')
  expect(settledText(parts, { [clash.key]: { pick: 'theirs' } })).toBe('Their heading\nNew caption\n')
})

test('lines that cannot be paired up stay in the conflict', () => {
  const parts = partsOf('A\nB\n', 'X\nB\n', 'C\n')
  const [clash] = parts.filter((p) => p.kind === 'clash')
  expect(settledText(parts, { [clash.key]: { pick: 'mine' } })).toBe('X\nB\n')
  expect(settledText(parts, { [clash.key]: { pick: 'theirs' } })).toBe('C\n')
})

test('lines added and removed in equal number are not taken for the same lines', () => {
  const parts = partsOf('A\nB\nC\n', 'A\nM\nC\n', 'X\nM\nB\n')
  const clashes = parts.filter((p) => p.kind === 'clash')
  expect(clashes).not.toEqual([])
  const pick = (pick: 'mine' | 'theirs') => settledText(parts, Object.fromEntries(clashes.map((c) => [c.key, { pick }])))
  expect(pick('mine')).toBe('A\nM\nC\n')
  expect(pick('theirs')).toBe('X\nM\nB\n')
})

test('a choice never moves to another conflict with the same texts', () => {
  const file = (first: string, second: string, above = '') => `${above}a\n${first}\nb\nc\nd\n${second}\ne\n`
  const base = file('old', 'old')
  const mine = file('mine', 'mine')
  const [first, second] = clashesIn(base, mine, file('theirs', 'theirs'))
  expect(first.key).not.toBe(second.key)
  const keysOf = (mine: string, theirs: string) => clashesIn(base, mine, theirs).map((c) => c.key)
  expect(keysOf(mine, file('changed', 'theirs'))).not.toContain(first.key)
  // Four lines more above puts the first where the second was.
  expect(keysOf(mine, file('theirs', 'theirs', '1\n2\n3\n4\n'))).toEqual([first.key, second.key])
  expect(keysOf(file('mine', 'mine', '1\n2\n3\n4\n'), file('theirs', 'theirs'))).not.toContain(second.key)
})

test('a long file with many repeated rows is cut up quickly, and part by part', () => {
  const file = (heading: string, caption: string) => `${heading}\n${'missing,0\n'.repeat(3000)}${caption}\n`
  const start = performance.now()
  const parts = partsOf(file('Heading', 'Caption'), file('My heading', 'Caption'), file('Their heading', 'New caption'))
  expect(performance.now() - start).toBeLessThan(500)
  expect(parts).toEqual([
    { kind: 'clash', key: expect.any(String), mine: 'My heading\n', theirs: 'Their heading\n' },
    { kind: 'agreed', text: file('', 'New caption').slice(1) },
  ])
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
