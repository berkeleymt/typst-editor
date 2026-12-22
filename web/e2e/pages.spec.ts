// What the preview shows, and what clicking in it does.
//
// `test.fail` marks a known bug: once it is fixed the test fails until it is made a plain `test`.
import { expect, test } from './support/fixtures.ts'

/** The first preview in a browser waits for the compiler to load. */
const LOADING = { timeout: 60_000 }

test('the preview comes back once text that crashed the compiler is gone', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Badger' }, 'Alice')
  await alice.open('main.typ')
  await expect(alice.preview.getByText('Badger')).toBeAttached(LOADING)
  await alice.replaceText(`#${'('.repeat(5000)}1${')'.repeat(5000)}`)
  await expect(await alice.openProblems({ timeout: 30_000 })).toContainText('The preview failed')
  await alice.page.keyboard.press('Escape')
  await alice.replaceText('Walrus')
  await expect(alice.preview.getByText('Walrus')).toBeAttached({ timeout: 30_000 })
})

test("a file with an error doesn't show the last file's pages", async ({ startSession }) => {
  const [alice] = await startSession({ 'good.typ': 'Badger', 'bad.typ': '#missing' }, 'Alice')
  await alice.open('good.typ')
  await expect(alice.preview.getByText('Badger')).toBeAttached(LOADING)
  await alice.switchTo('bad.typ')
  await expect(await alice.openProblems()).toContainText('unknown variable')
  await expect(alice.preview.getByText('Badger')).not.toBeAttached()
})

test('a link to another place in the document scrolls there', async ({ startSession }) => {
  const [alice] = await startSession(
    { 'main.typ': '#link(<target>)[Go there]\n#pagebreak()\n#pagebreak()\n#pagebreak()\n= Walrus <target>' },
    'Alice',
  )
  await alice.open('main.typ')
  const target = alice.preview.getByText('Walrus')
  await expect(target).toBeAttached(LOADING)
  await expect(target).not.toBeInViewport()
  const link = alice.preview.getByText('Go there')
  const box = (await link.boundingBox())!
  await alice.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(target).toBeInViewport()
})

test('a new compiler takes over from one that has grown large, without redrawing the pages', async ({ startSession }) => {
  // The compiler keeps the list made for each text there has been.
  const [alice] = await startSession(
    {
      'main.typ': '#let x = "walrus"\nBadger\n#pagebreak()\n#let list(x) = range(1000000)\n#x #list(x).len()\n',
      'closed.typ': 'Otter\r\nwith Windows line endings\r\n',
    },
    'Alice',
  )
  const { page } = alice
  await alice.open('closed.typ')
  await expect(alice.preview.getByText('Otter')).toBeAttached(LOADING)
  await alice.switchTo('main.typ')
  const badger = alice.preview.getByText('Badger')
  await expect(badger).toBeAttached(LOADING)
  await page.waitForLoadState('networkidle')

  const drawn = await badger.elementHandle()
  let started = false
  let ended = false
  page.on('worker', () => (started = true))
  for (const worker of page.workers()) worker.on('close', () => (ended = true))

  await alice.goToEndOf(1)
  await page.keyboard.press('ArrowLeft')
  let text = 'walrus'
  while (!started && text.length < 60) {
    await page.keyboard.type('b')
    text += 'b'
    await expect(alice.preview.getByText(text)).toBeAttached()
    await page.waitForTimeout(1500)
  }
  await expect.poll(() => ended, LOADING).toBe(true)
  expect(await badger.evaluate((now, before) => now === before, drawn)).toBe(true)
  await page.keyboard.type('c')
  await expect(alice.preview.getByText(`${text}c`)).toBeAttached()
})
