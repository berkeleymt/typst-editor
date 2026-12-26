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

  // Typed itself, as none was added for it.
  await alice.replaceText('#table(\n  columns: 2,')
  await page.keyboard.press('Control+End')
  await alice.type('\n)')
  await expect.poll(() => alice.text()).toBe('#table(\n  columns: 2,\n)')
})

test('lines are indented far down in a long file too', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '\n' }, 'Alice')
  await alice.open('main.typ')
  const above = 'Some words\n'.repeat(400)
  await alice.replaceText(`${above}#table(\n  columns: 2,`)
  await alice.page.keyboard.press('Control+End')
  await alice.type('\n[a],\n)')
  await expect.poll(() => alice.savedText('main.typ')).toBe(`${above}#table(\n  columns: 2,\n  [a],\n)`)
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

test('strings and raw text in brackets keep their own indentation', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')

  for (const [before, typed, after] of [
    ['#text("a\n    b', '\nc\n)', '#text("a\n    b\n    c\n    )'],
    ['#text("say \\"a\\"\nb', '\nc', '#text("say \\"a\\"\nb\nc'],
    ['#figure(\n  ```py\n  if ready:\n      run()', '\nstop()\n)', '#figure(\n  ```py\n  if ready:\n      run()\n      stop()\n      )'],
    // Brackets that are only text don't close the cell.
    ['#table(\n  [\n    - See [API]\n      - Details', '\n- More', '#table(\n  [\n    - See [API]\n      - Details\n      - More'],
    // Nor do strings and raw text that are over.
    ['#table(\n      "a", `b`, ``, ```c```,', '\nd', '#table(\n      "a", `b`, ``, ```c```,\n  d'],
  ]) {
    await alice.replaceText(before)
    await page.keyboard.press('Control+End')
    await alice.type(typed)
    await expect.poll(() => alice.text()).toBe(after)
  }

  // From the middle of a string on one line.
  await alice.replaceText('#text("ab")')
  await page.keyboard.press('Control+End')
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
  await alice.type('\n')
  await expect.poll(() => alice.text()).toBe('#text("a\nb")')
})
