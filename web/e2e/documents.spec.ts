/** Writing documents made of several files: what the preview shows, and what the editor knows about them. */
import type { Page } from '@playwright/test'

import { packageArchive, picture, renamedFont } from './support/documents.ts'
import { expect, LOADING, test } from './support/fixtures.ts'

// The service worker's own requests can't be answered by a test.
test.use({ serviceWorkers: 'block' })

const drawn = (page: Page) => page.locator('.typst-pages').evaluate((host) => (host.shadowRoot ?? host).innerHTML)
test('an edit to a chapter stays in the pinned preview after leaving the chapter before it is saved', async ({ startSession }) => {
  const [person] = await startSession(
    { 'main.typ': '#include "handbook/welcome.typ"\n', 'handbook/welcome.typ': 'Welcome.\n' },
    'Alice',
  )
  const { page } = person
  await person.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await expect(person.preview).toContainText('Welcome.', LOADING)

  await person.switchTo('handbook/welcome.typ')
  await person.typeAtEndOf(1, ' Lunch is at noon.')
  await person.switchTo('main.typ')
  await expect(person.preview).toContainText('Lunch is at noon.')
  await person.seesSaved()
  await expect.poll(() => person.savedText('handbook/welcome.typ')).toContain('noon.')
  // Long enough for the saved file to have reached the preview.
  await page.waitForTimeout(1500)
  await expect(person.preview).toContainText('Lunch is at noon.')

  // From here on the saved file counts again.
  await person.replace('handbook/welcome.typ', 'Rewritten.\n')
  await expect(person.preview).toContainText('Rewritten.')
})

test('replacing an image shows the new one', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '#image("diagram.svg")\n', 'diagram.svg': picture('red') }, 'Alice')
  const shown = () =>
    person.preview.evaluate((element) =>
      [...(element.shadowRoot ?? element).querySelectorAll('image')].map((image) => atob((image.getAttribute('href') ?? image.getAttribute('xlink:href'))!.split(',')[1])).join(),
    )
  await person.open('main.typ')
  await expect.poll(shown, LOADING).toContain('red')
  await person.replace('diagram.svg', picture('blue'))
  await expect.poll(shown).toContain('blue')
})

test('the preview notices files added, renamed and deleted after it first asked for them', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '#include "part.typ"\n' }, 'Alice')
  const { page } = person
  await person.open('main.typ')
  await expect(page.getByText('1 error', { exact: true })).toBeVisible(LOADING)

  await person.replace('part.typ', 'Sixteen badgers.\n')
  await expect(person.preview).toContainText('Sixteen badgers.')
  await expect(page.getByText('1 error', { exact: true })).toBeHidden()

  await person.rename('part.typ', 'other.typ')
  await expect(page.getByText('1 error', { exact: true })).toBeVisible()
  await person.rename('other.typ', 'part.typ')
  await expect(page.getByText('1 error', { exact: true })).toBeHidden()

  // Also while it is open.
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await person.switchTo('part.typ')
  await person.remove('part.typ')
  await expect(page.getByText('1 error', { exact: true })).toBeVisible()
})

test('a package whose download failed is tried again, and is known to completion', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '#import "@preview/banner:0.1.0"\n#banner.canvas[Hello]\n' }, 'Alice')
  const { page } = person
  let working = false
  await page.context().route('**/api/typst/packages/**', (route) =>
    working
      ? route.fulfill({
          body: packageArchive({
            'typst.toml': '[package]\nname = "banner"\nversion = "0.1.0"\nentrypoint = "src/lib.typ"\n',
            'src/lib.typ': '#import "draw.typ": *\n',
            'src/draw.typ': '#let canvas(body) = [Banner: #body]\n',
          }),
        })
      : route.fulfill({ status: 503 }),
  )
  await person.open('main.typ')
  await expect(await person.openProblems(LOADING)).toContainText("couldn't download @preview/banner:0.1.0")
  await page.keyboard.press('Escape')

  working = true
  await person.typeAtEndOf(2, ' World')
  await expect(person.preview).toContainText('Banner: Hello')

  await person.typeAtEndOf(2, ' #banner.can')
  await page.keyboard.press('Control+Space')
  await expect(page.getByRole('option', { name: /^canvas/ })).toBeVisible(LOADING)
})

test('a font uploaded to the workspace is used, and a missing one gives a warning', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '#set text(font: "Handbk Sans Mono")\nHello\n' }, 'Alice')
  const { page } = person
  await person.open('main.typ')
  await expect(await person.openProblems(LOADING)).toContainText('unknown font family: handbk sans mono')
  await page.keyboard.press('Escape')
  const before = await drawn(page)

  const { request } = page.context()
  const names: string[] = await (await request.get('/api/typst/fonts')).json()
  for (const name of names) {
    const font = await (await request.get(`/api/typst/fonts/${name}`)).body()
    const renamed = renamedFont(font, 'DejaVu Sans Mono', 'Handbk Sans Mono')
    if (!renamed.equals(font)) await person.replace(`fonts/${name}.ttf`, renamed)
  }
  await expect(page.getByText('1 warning', { exact: true })).toBeHidden()
  await expect(person.preview).toContainText('Hello')
  await expect.poll(() => drawn(page)).not.toBe(before)
})

test('errors name the missing file, and one in an included file counts once', async ({ startSession }) => {
  const [person] = await startSession(
    { 'main.typ': '#include "chapters/one.typ"\n', 'chapters/one.typ': '#image("missing-north-desk.png")\n' },
    'Alice',
  )
  await person.open('main.typ')
  const problems = await person.openProblems(LOADING)
  await expect(problems).toContainText('file not found (searched at chapters/missing-north-desk.png)')
  await expect(problems.getByRole('listitem')).toHaveCount(1)

  await person.replace('chapters/one.typ', '#text(size: 11)[Event check in]\n')
  await expect(problems).toContainText('expected length, found integer')
  await expect(problems).toContainText('from line 1')
  await expect(problems.getByRole('listitem')).toHaveCount(1)
})

test('several missing files are each named where they are used', async ({ startSession }) => {
  const [person] = await startSession(
    {
      'main.typ':
        '#let asset = "logo.png"\n' +
        '#context [🦡 #image("a.png")]\n' +
        '#context image(\n"//maps two/b.png")\n' +
        '#context image(asset)\n' +
        '#context image("old-a.png".replace("old-", ""))\n' +
        '#context image("old-a.png")\n' +
        '#context { import "@preview/banner:0.1.0": * }\n' +
        '#import "@preview/outer:0.1.0": inner\n#context inner()\n',
    },
    'Alice',
  )
  const { page } = person
  await page.context().route('**/api/typst/packages/**', (route) =>
    route.request().url().includes('outer-')
      ? route.fulfill({
          body: packageArchive({
            'typst.toml': '[package]\nname = "outer"\nversion = "0.1.0"\nentrypoint = "lib.typ"\n',
            'lib.typ': '#let inner() = { import "@preview/inner:1.0.0": * }\n',
          }),
        })
      : route.fulfill({ status: 503 }),
  )
  await person.open('main.typ')
  const problems = await person.openProblems(LOADING)
  await expect(problems.getByText('file not found (searched at a.png)')).toBeVisible()
  await expect(problems.getByText('file not found (searched at maps two/b.png)')).toBeVisible()
  // A path that is worked out isn't guessed at.
  await expect(problems.getByText('file not found (searched at old-a.png)')).toHaveCount(1)
  // Only the imports are blamed on the downloads.
  await expect(problems.getByText("couldn't download @preview/banner:0.1.0")).toHaveCount(1)
  await expect(problems.getByText("couldn't download @preview/inner:1.0.0")).toHaveCount(1)
  await expect(problems.getByRole('listitem')).toHaveCount(7)
})

test('image names complete, from the folder of the file or of the workspace', async ({ startSession }) => {
  const [person] = await startSession(
    { 'chapters/one.typ': '#image("")\n#image(\n  "old.png")\n#image(alt: "Chart")\n', 'images/diagram.png': '' },
    'Alice',
  )
  const { page } = person
  const relative = page.getByRole('option', { name: '../images/diagram.png', exact: true })
  const cursorBefore = async (line: number, end: string) => {
    await person.goToEndOf(line)
    for (let i = 0; i < end.length; i++) await page.keyboard.press('ArrowLeft')
  }
  await person.open('chapters/one.typ')
  await cursorBefore(1, '")')
  await page.keyboard.press('Control+Space')
  await expect(relative).toBeVisible()
  await page.keyboard.type('/')
  await page.getByRole('option', { name: '/images/diagram.png', exact: true }).click()
  await expect.poll(() => person.text()).toContain('#image("/images/diagram.png")')

  // Picking a name replaces the old one, also what is after the cursor.
  await cursorBefore(3, 'old.png")')
  await page.keyboard.press('Control+Space')
  await relative.click()
  await expect.poll(() => person.text()).toContain('"../images/diagram.png")')
  expect(await person.text()).not.toContain('old.png')

  // A name that has no closing quote yet doesn't reach into the next string.
  await cursorBefore(4, 'alt: "Chart")')
  await page.keyboard.type('"')
  await page.keyboard.press('Control+Space')
  const picked = '#image("../images/diagram.pngalt: "Chart")'
  await expect(async () => {
    // Typing the quote had already opened a list, and CodeMirror ignores a click on it while it asks for the new one.
    if (!(await person.text()).includes(picked)) await relative.click({ timeout: 1_000 })
    await expect.poll(() => person.text(), { timeout: 1_000 }).toContain(picked)
  }).toPass()
})

test('F12 opens definitions here and in other files', async ({ startSession }) => {
  const [person] = await startSession(
    {
      'main.typ': '#import "lib/style.typ": title\n#let answer-line = [Answer]\n#title[Hi]\n#answer-line\n',
      'lib/style.typ': '// Styles\n#let title(body) = strong(body)\n',
    },
    'Alice',
  )
  const { page } = person
  const cursorLine = page.locator('.cm-activeLine')
  await person.open('main.typ')
  // Once the language server is up.
  await expect(async () => {
    await person.goToEndOf(4)
    await page.keyboard.press('F12')
    await expect(cursorLine).toContainText('#let answer-line', { timeout: 2000 })
  }).toPass(LOADING)

  await person.goToEndOf(3)
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('F12')
  await expect(cursorLine).toContainText('#let title(body)')
})

test('emoji show once their font is here, which the other text does not wait for', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Brain: 🧠 2️⃣🟰\n' }, 'Alice')
  const { page } = alice
  const emojiFont: string = await (await page.request.get('/api/typst/emoji-font')).json()
  let send = () => {}
  const held = new Promise<void>((resolve) => (send = resolve))
  await page.context().route(`**/api/typst/fonts/${emojiFont}`, async (route) => {
    await held
    await route.continue()
  })

  await alice.open('main.typ')
  await expect(alice.preview).toContainText('Brain', { timeout: 90_000 })
  const pictures = alice.preview.locator('image')
  await expect(pictures).toHaveCount(0)
  send()
  await expect(pictures).toHaveCount(3)
})
