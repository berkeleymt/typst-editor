import { expect, test } from './support/fixtures.ts'

test('lines in brackets are indented one step, and the closing bracket goes back', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')

  // Typing the indentation as well doesn't add up from line to line.
  await alice.replaceText('')
  await alice.type('#table(\n  columns: 2,\n  [a], [b],\n[c], [d],')
  await expect.poll(() => alice.text()).toBe('#table(\n    columns: 2,\n    [a], [b],\n  [c], [d],\n)')

  await alice.replaceText('')
  await alice.type('#table(columns: 2,\n[a],\n[b],\n)\nafter')
  await expect.poll(() => alice.text()).toBe('#table(columns: 2,\n  [a],\n  [b],\n)\nafter')

  // Closed at the end of a deeper line.
  await alice.replaceText('#table(\n  columns: 2,\n  [a], [b])')
  await page.keyboard.press('Control+End')
  await alice.type('\nafter')
  await expect.poll(() => alice.text()).toBe('#table(\n  columns: 2,\n  [a], [b])\nafter')
})

test('text keeps the indentation of the line above', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')

  await alice.replaceText('- a\n  - b #emph[c]')
  await page.keyboard.press('Control+End')
  await alice.type('\n- d')
  await expect.poll(() => alice.text()).toBe('- a\n  - b #emph[c]\n  - d')

  await alice.replaceText('')
  await alice.type('#block[\n- a\n  - b #emph[c')
  await page.keyboard.press('End')
  await alice.type('\n- d')
  await expect.poll(() => alice.text()).toBe('#block[\n  - a\n    - b #emph[c]\n    - d\n]')
})
