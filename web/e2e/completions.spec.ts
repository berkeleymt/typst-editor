import { expect, LOADING, type Person, test } from './support/fixtures.ts'

const option = (person: Person, name: string) => person.page.getByRole('option', { name })

/** Asks for completions at the end of a line. */
async function complete(person: Person, line: number) {
  await person.goToEndOf(line)
  await person.page.keyboard.press('Control+Space')
}

/** Asks for completions again until this one is there. */
async function expectSoon(person: Person, name: string, timeout = 15_000) {
  await expect(async () => {
    await person.page.keyboard.press('Escape')
    await person.page.keyboard.press('Control+Space')
    await expect(option(person, name)).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout })
}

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
  await complete(alice, 5)
  for (const name of ['zebra-one', 'zebra-two', 'zebra-three', 'zebra-four']) {
    await expect(option(alice, name)).toBeVisible(LOADING)
  }
})

// Their addresses have to be encoded, which tinymist's WebAssembly build doesn't do.
for (const path of ['my lib/s t.typ', '中/x.typ', 'a#b/c.typ', '100%/x.typ', 'a%20b.typ']) {
  test(`names complete from ${path}`, async ({ startSession }) => {
    const files = { 'main.typ': `#import "plain.typ": *\n#import "${path}": *\n\n#zeb`, 'plain.typ': '#let zebra-one = 1\n', [path]: '#let zebra-two = 2\n' }
    const [alice] = await startSession(files, 'Alice')
    await alice.open('main.typ')
    await complete(alice, 4)
    // Both files are asked for together, so once one is there the other doesn't take long.
    await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)
    await expectSoon(alice, 'zebra-two', 3_000)
  })
}

test('a file named like the encoded name of another is not taken for it', async ({ startSession }) => {
  const [alice] = await startSession(
    {
      'main.typ': '#import "a%23b.typ": *\n#import "a#b.typ": *\n\n#zebra-one\n#zebra-two\n#zeb',
      'a%23b.typ': '#let zebra-one = 1\n',
      'a#b.typ': '#let zebra-two = 2\n',
    },
    'Alice',
  )
  const { page } = alice
  await alice.open('main.typ')
  await complete(alice, 6)
  await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)
  await expect(option(alice, 'zebra-two')).toBeVisible()
  await page.keyboard.press('Escape')
  for (const [line, name] of [[3, 'zebra-one'], [4, 'zebra-two']] as const) {
    await page.locator('.cm-line').nth(line).getByText(name).click()
    await page.keyboard.press('F12')
    await expect(page.locator('.cm-activeLine')).toContainText(`#let ${name}`)
    await alice.switchTo('main.typ')
  }
})

test('a file whose path has to be encoded is explained, opened and kept up to date', async ({ startSession }) => {
  const path = 'my 中/a#b 100%/s t.typ'
  const [alice, bob] = await startSession(
    {
      'main.typ': `#import "${path}": *\n\n#zebra-two()\n#zeb`,
      [path]: '#import "n é.typ": zebra-near\n/// Has two stripes.\n#let zebra-two() = zebra-near\n',
      'my 中/a#b 100%/n é.typ': '// Near\n#let zebra-near = 1\n',
    },
    'Alice',
    'Bob',
  )
  const { page } = alice
  const cursorLine = page.locator('.cm-activeLine')
  await alice.open('main.typ')
  await complete(alice, 4)
  await expect(option(alice, 'zebra-two')).toBeVisible(LOADING)
  await page.keyboard.press('Escape')

  await page.locator('.cm-line').nth(2).getByText('zebra-two').hover()
  await expect(page.locator('.cm-docs')).toContainText('Has two stripes.')
  await page.mouse.move(0, 0)

  await page.locator('.cm-line').nth(2).getByText('zebra-two').click()
  await page.keyboard.press('F12')
  await expect(cursorLine).toContainText('#let zebra-two')
  await alice.typeAtEndOf(3, '\n#let zebra-three = 3')
  await page.locator('.cm-line').nth(2).getByText('zebra-near').click()
  await page.keyboard.press('F12')
  await expect(cursorLine).toContainText('#let zebra-near')

  await alice.switchTo('main.typ')
  await complete(alice, 4)
  await expect(option(alice, 'zebra-three')).toBeVisible()
  await bob.replace(path.split('/').map(encodeURIComponent).join('/'), '#let zebra-four = 4\n')
  await expectSoon(alice, 'zebra-four')
})

test('a name added to an imported file completes after switching back', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '#import "lib/style.typ": *\n\n#zeb', 'lib/style.typ': '#let zebra-one = 1\n' }, 'Alice')
  await alice.open('main.typ')
  await complete(alice, 3)
  await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)
  await alice.page.keyboard.press('Escape')

  await alice.switchTo('lib/style.typ')
  await alice.typeAtEndOf(1, '\n#let zebra-two = 2')
  await alice.switchTo('main.typ')
  await complete(alice, 3)
  await expect(option(alice, 'zebra-two')).toBeVisible()
})

const LIBRARY = { 'main.typ': '#import "style.typ": *\n\n#zeb', 'style.typ': '#let zebra-one = 1\n' }

test('a name added before the language server has started completes', async ({ startSession }) => {
  const [alice] = await startSession(LIBRARY, 'Alice')
  await alice.open('style.typ')
  await alice.typeAtEndOf(1, '\n#let zebra-two = 2')
  await alice.switchTo('main.typ')
  await complete(alice, 3)
  await expect(option(alice, 'zebra-two')).toBeVisible(LOADING)
})

test("a colleague's change made while the language server starts completes", async ({ startSession }) => {
  const [alice, bob] = await startSession(LIBRARY, 'Alice', 'Bob')
  await alice.open('style.typ')
  await alice.switchTo('main.typ')
  await bob.replace('style.typ', '#let zebra-two = 2\n')
  await complete(alice, 3)
  await expect(alice.page.locator('.cm-tooltip-autocomplete')).toBeVisible(LOADING)
  await expectSoon(alice, 'zebra-two')
})

test("a colleague's change to a file opened before the one importing it completes", async ({ startSession }) => {
  const [alice, bob] = await startSession(LIBRARY, 'Alice', 'Bob')
  await alice.open('style.typ')
  await alice.switchTo('main.typ')
  await complete(alice, 3)
  await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)

  await bob.replace('style.typ', '#let zebra-two = 2\n')
  await expectSoon(alice, 'zebra-two')
})

test('names from a file deleted while it was open no longer complete', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...LIBRARY, 'main.typ': '#let zebra-own = 0\n#import "style.typ": *\n\n#zeb' }, 'Alice', 'Bob')
  await alice.open('main.typ')
  await complete(alice, 4)
  await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)
  await alice.page.keyboard.press('Escape')

  await alice.switchTo('style.typ')
  await bob.remove('style.typ')
  await alice.content.waitFor({ state: 'hidden' })
  await alice.page.evaluate((url) => window.history.pushState({}, '', url), alice.page.url().replace('style.typ', 'main.typ'))
  await complete(alice, 4)
  await expect(option(alice, 'zebra-own')).toBeVisible()
  await expect(option(alice, 'zebra-one')).toBeHidden()
})

test('a key added to a data file completes after switching back', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '#let data = json("data.json")\n\n#data.zeb', 'data.json': '{ "zebra-one": 1 }' }, 'Alice')
  await alice.open('main.typ')
  await complete(alice, 3)
  await expect(option(alice, 'zebra-one')).toBeVisible(LOADING)
  await alice.page.keyboard.press('Escape')

  await alice.switchTo('data.json')
  await alice.replaceText('{ "zebra-two": 2 }')
  await expect.poll(() => alice.savedText('data.json')).toContain('zebra-two')
  await alice.switchTo('main.typ')
  await complete(alice, 3)
  // The language server reads the file again a moment after it is saved.
  await expectSoon(alice, 'zebra-two')
})
