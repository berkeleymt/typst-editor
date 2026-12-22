import { expect, test } from './support/fixtures.ts'

const FILE = `= One
a
b
== Inside
c

= Two
\`\`\`
= Not a heading
\`\`\`
d
`

test('sections fold, and a folded heading shows that something in it changed', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': FILE }, 'Alice', 'Bob')
  const { page } = alice
  const lines = page.locator('.cm-line')
  await alice.open('main.typ')

  await page.locator('.cm-gutters').hover()
  const arrows = page.locator('.cm-foldGutter').getByTitle('Fold line').filter({ visible: true })
  await expect(arrows).toHaveCount(3)
  await arrows.first().click()
  await expect(lines).toHaveText(['= One…', '', '= Two', '```', '= Not a heading', '```', 'd', ''])
  expect(await alice.markedLines()).toEqual([])

  // Someone else's change at the very end of the fold.
  await bob.open('main.typ')
  await bob.typeAtEndOf(5, '!')
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed'])
  await expect(lines.first()).not.toContainText('!')
  await expect(lines).toHaveCount(8)

  await page.locator('.cm-foldPlaceholder').click()
  await expect.poll(() => alice.markedLines()).toEqual(['5 changed'])

  // Lines gone right after a section are not inside it.
  await bob.deleteLastCharacters(5, 1)
  await bob.deleteLastCharacters(6, 1)
  await expect.poll(() => alice.markedLines()).toEqual(['6 removed'])
  await arrows.first().click()
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect.poll(() => alice.markedLines()).toEqual(['2 removed'])
})

test('sections fold from the keyboard, with and without vim keys', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': FILE }, 'Alice')
  const { page } = alice
  const placeholder = page.locator('.cm-foldPlaceholder')
  await alice.open('main.typ')
  await alice.goToEndOf(1)
  await page.keyboard.press('Control+Shift+BracketLeft')
  await expect(placeholder).toHaveCount(1)
  await page.keyboard.press('Control+Shift+BracketRight')
  await expect(placeholder).toHaveCount(0)

  await alice.useVim()
  await page.reload()
  await alice.goToEndOf(1)
  await page.keyboard.type('zc')
  await expect(placeholder).toHaveCount(1)
  await page.keyboard.type('zo')
  await expect(placeholder).toHaveCount(0)
  await page.keyboard.type('zM')
  await expect(placeholder).toHaveCount(2)
  await page.keyboard.type('zR')
  await expect(placeholder).toHaveCount(0)
})
