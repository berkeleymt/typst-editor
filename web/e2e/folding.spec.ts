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
  await expect.poll(() => alice.markedLines()).toEqual(['1 hidden'])
  await expect(lines.first()).not.toContainText('!')
  await expect(lines).toHaveCount(8)

  // Clicking the heading's mark opens the section at what changed.
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['c'], after: ['c!'] })
  await expect.poll(() => alice.markedLines()).toEqual(['5 openRemoved', '6 openAdded'])
  await alice.clickMark(1)

  // Lines gone right after a section are not inside it.
  await bob.deleteLastCharacters(5, 1)
  await bob.deleteLastCharacters(6, 1)
  await expect.poll(() => alice.markedLines()).toEqual(['6 removed'])
  await arrows.first().click()
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect.poll(() => alice.markedLines()).toEqual(['2 removed'])
})

test('the mark on a folded heading opens what is hidden, not what is next to it', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'zero\ngone\n= One\na\nb\n= Two\nc\nd' }, 'Alice')
  const { page } = alice
  const fold = async (heading: string) => {
    await page.locator('.cm-gutters').hover()
    const at = await page.locator('.cm-line', { hasText: heading }).boundingBox()
    const arrows = page.locator('.cm-foldGutter').getByTitle('Fold line').filter({ visible: true })
    for (const arrow of await arrows.all()) {
      const box = await arrow.boundingBox()
      if (Math.abs(box!.y + box!.height / 2 - at!.y - at!.height / 2) < 8) return arrow.click()
    }
    throw new Error(`no arrow at ${heading}`)
  }
  await alice.open('main.typ')
  await alice.deleteLastCharacters(2, '\ngone'.length)
  await alice.typeAtEndOf(4, '!')
  await alice.deleteLastCharacters(7, '\nd'.length)
  await expect.poll(() => alice.markedLines()).toEqual(['2 removed', '4 changed', '6 removedBelow'])

  await fold('= One')
  await expect.poll(() => alice.markedLines()).toEqual(['2 hidden', '2 removed', '4 removedBelow'])
  await page.locator('.cm-change-hidden').click()
  expect(await alice.openedChange()).toEqual({ before: ['b'], after: ['b!'] })

  await fold('= Two')
  await page.locator('.cm-change-hidden').click()
  expect(await alice.openedChange()).toEqual({ before: ['b', 'd'], after: ['b!'] })
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0)

  for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Close', exact: true }).first().click()
  expect(await alice.openedChange()).toEqual({ before: [], after: [] })

  // A change that starts at the heading and goes on inside.
  await alice.typeAtEndOf(5, '!')
  await alice.typeAtEndOf(6, '!')
  await fold('= Two!')
  await page.locator('.cm-change-changed').last().click()
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0)
  await expect(page.locator('.cm-diff-added').last()).toHaveText('c!')
})

test('a fold keeps to its section while someone else types at its edges', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': '= One\na\n\n= Two\nb\n' }, 'Alice', 'Bob')
  const { page } = alice
  const placeholder = page.locator('.cm-foldPlaceholder')
  const lines = page.locator('.cm-line')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await page.locator('.cm-gutters').hover()
  await page.locator('.cm-foldGutter').getByTitle('Fold line').filter({ visible: true }).first().click()
  await expect(lines).toHaveCount(5)

  // Under the heading, then at the end of the section.
  await bob.typeAtEndOf(1, ' more\nfirst')
  await expect.poll(() => bob.text()).toContain('= One more\nfirst\na\n')
  await expect(lines.first()).toContainText('= One more')
  await bob.typeAtEndOf(3, '\nlast')
  await expect(lines).toHaveCount(5)
  await expect(lines.first()).not.toContainText(/first|last/)
  await expect(placeholder).toHaveCount(1)

  // A new section is not part of the folded one.
  await bob.typeAtEndOf(4, '\n= New\nshown')
  await expect(lines.filter({ hasText: '= New' })).toHaveCount(1)
  await expect(lines.filter({ hasText: 'shown' })).toHaveCount(1)
  await expect(lines.filter({ hasText: 'last' })).toHaveCount(0)
  await expect(placeholder).toHaveCount(1)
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

  // From inside a section, the innermost one that is still open.
  await alice.goToEndOf(5)
  await page.keyboard.type('zc')
  await expect(placeholder).toHaveCount(1)
  await expect(page.locator('.cm-line')).toHaveCount(11)
  await page.keyboard.type('zc')
  await expect(page.locator('.cm-line')).toHaveCount(8)
})
