import { expect, test } from './support/fixtures.ts'

/** The language server is a large download, and the first request waits for it. */
const FIRST = { timeout: 30_000 }

test('names from every import complete right after opening the file', async ({ startSession }) => {
  const [alice] = await startSession(
    {
      'main.typ': '#import "a.typ": *\n#import "b.typ": *\n#import "c.typ": *\n\n#zeb',
      'a.typ': '#let zebra-one = 1\n',
      'b.typ': '#let zebra-two = 2\n',
      'c.typ': '#import "d.typ": *\n#let zebra-three = 3\n',
      'd.typ': '#let zebra-four = 4\n',
    },
    'Alice',
  )
  await alice.open('main.typ')
  await alice.goToEndOf(5)
  await alice.page.keyboard.press('Control+Space')
  for (const name of ['zebra-one', 'zebra-two', 'zebra-three', 'zebra-four']) {
    await expect(alice.page.getByRole('option', { name })).toBeVisible(FIRST)
  }
})

// tinymist's WebAssembly build doesn't decode the paths in the addresses it is given,
// so a file whose address has to be encoded is never the one it asked for.
for (const path of ['my lib/s t.typ', '中/x.typ', 'a#b/c.typ', '100%/x.typ']) {
  test.fail(`names complete from ${path}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': `#import "${path}": *\n\n#zeb`, [path]: '#let zebra-one = 1\n' }, 'Alice')
    await alice.open('main.typ')
    await alice.goToEndOf(3)
    await alice.page.keyboard.press('Control+Space')
    await expect(alice.page.getByRole('option', { name: 'zebra-one' })).toBeVisible(FIRST)
  })
}

test('a name added to an imported file completes after switching back', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '#import "lib/style.typ": *\n\n#zeb', 'lib/style.typ': '#let zebra-one = 1\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.goToEndOf(3)
  await alice.page.keyboard.press('Control+Space')
  await expect(alice.page.getByRole('option', { name: 'zebra-one' })).toBeVisible(FIRST)
  await alice.page.keyboard.press('Escape')

  await alice.switchTo('lib/style.typ')
  await alice.typeAtEndOf(1, '\n#let zebra-two = 2')
  await alice.switchTo('main.typ')
  await alice.goToEndOf(3)
  await alice.page.keyboard.press('Control+Space')
  await expect(alice.page.getByRole('option', { name: 'zebra-two' })).toBeVisible()
})
