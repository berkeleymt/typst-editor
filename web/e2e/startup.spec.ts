/** What the preview downloads to start and to show another file, which decides how long both take on a real connection. */
import { expect, test } from './support/fixtures.ts'

test.use({ trace: 'off' })

const isLarge = (url: string) => /\.wasm$|\/api\/typst\/fonts\/./.test(new URL(url).pathname)

test('the compiler and fonts are sent compressed, and kept even where the service worker is refused', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '= Demo\n' }, 'Alice')
  const { page } = person
  await page.addInitScript(() => {
    navigator.serviceWorker.register = () => Promise.reject(new TypeError('A bad HTTP response code (403) was received'))
  })
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  const encodings = new Map<string, string | undefined>()
  page.on('response', (response) => {
    if (isLarge(response.url())) encodings.set(response.url(), response.headers()['content-encoding'])
  })

  await person.open('main.typ')
  await expect(person.preview).toContainText('Demo', { timeout: 90_000 })
  expect([...encodings.keys()].some((url) => url.includes('web_compiler'))).toBe(true)

  // Keeping them finishes a moment after the preview starts.
  const kept = () => page.evaluate(async () => (await (await caches.open('typst-editor-v1')).keys()).map(({ url }) => url))
  await expect.poll(async () => (await kept()).filter(isLarge).length).toBeGreaterThanOrEqual(encodings.size)
  // The language server starts after the preview, so its download may not have been counted yet.
  await expect.poll(async () => (await kept()).some((url) => url.includes('tinymist')), { timeout: 60_000 }).toBe(true)
  // The emoji font comes after the pages.
  const emojiFont: string = await (await page.request.get('/api/typst/emoji-font')).json()
  await expect.poll(async () => (await kept()).some((url) => url.endsWith(emojiFont))).toBe(true)
  expect([...encodings].filter(([, encoding]) => encoding !== 'br')).toEqual([])
  const asked: string[] = []
  page.on('request', (request) => {
    if (isLarge(request.url())) asked.push(request.url())
  })
  await page.reload()
  await expect(person.preview).toContainText('Demo')
  expect(asked, 'asked for again on a second visit').toEqual([])
  expect(errors).toEqual([])
})

test('switching to a file with many includes reads them together', async ({ startSession }) => {
  const delayMs = 150
  const chapters = Array.from({ length: 20 }, (_, i) => `chapters/${i}.typ`)
  const [person] = await startSession(
    {
      'main.typ': '= Demo\n',
      'book.typ': chapters.map((path) => `#include "${path}"\n`).join(''),
      ...Object.fromEntries(chapters.map((path, i) => [path, `#import "../names.typ": name\n#name ${i}.\n`])),
      'names.typ': '#let name = "Chapter"\n',
    },
    'Alice',
  )
  await person.open('main.typ')
  await expect(person.preview).toContainText('Demo', { timeout: 90_000 })

  person.network.slowDown({ megabitsPerSecond: 100, delayMs })
  const started = performance.now()
  await person.switchTo('book.typ')
  await expect(person.preview).toContainText('Chapter 19.')
  const took = performance.now() - started
  console.log(`switching to a file with ${chapters.length} includes, ${delayMs} ms away: ${took.toFixed(0)} ms`)
  // One at a time they take at least this long.
  expect(took).toBeLessThan(chapters.length * delayMs)
})

test('an include that never finishes downloading only holds up the preview until it is taken out', async ({ startSession }) => {
  const [person] = await startSession(
    { 'main.typ': '= Demo\n', 'stuck.typ': '#include "chapter.typ"\n', 'chapter.typ': 'Chapter\n' },
    'Alice',
  )
  await person.page.clock.install()
  await person.open('main.typ')
  await expect(person.preview).toContainText('Demo', { timeout: 90_000 })

  const { clock } = person.page
  let stuck = 0
  await person.page.context().route('**/files/chapter.typ', () => void stuck++)
  await person.switchTo('stuck.typ')
  await expect.poll(() => stuck).toBeGreaterThan(0)
  await person.replaceText('Without the chapter')
  // The compiler is started again once it has taken too long.
  await clock.fastForward(30_000)
  await expect(person.preview).toContainText('Without the chapter')
})

test("a workspace's fonts are read together, and kept for the next visit", async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': '= Demo\n' }, 'Alice')
  const { page } = person
  const { request } = page.context()
  const [name] = (await (await request.get('/api/typst/fonts')).json()) as string[]
  const font = await (await request.get(`/api/typst/fonts/${name}`)).body()
  const count = 12
  // Bytes after the end make each a different file.
  for (let i = 0; i < count; i++) await person.replace(`fonts/${i}.ttf`, Buffer.concat([font, Buffer.from([i])]))

  let [asked, underway, most] = [0, 0, 0]
  const isFont = (url: string) => /\/files\/fonts\/\d+\.ttf$/.test(new URL(url).pathname)
  page.on('request', (request) => {
    if (!isFont(request.url())) return
    asked++
    most = Math.max(most, ++underway)
  })
  page.on('requestfinished', (request) => {
    if (isFont(request.url())) underway--
  })
  person.network.slowDown({ megabitsPerSecond: 100, delayMs: 150 })
  await person.open('main.typ')
  await expect(person.preview).toContainText('Demo', { timeout: 90_000 })
  expect(asked).toBe(count)
  expect(most).toBeGreaterThan(1)

  const kept = () => page.evaluate(async () => (await (await caches.open('typst-editor-workspaces')).keys()).length)
  await expect.poll(kept).toBe(count)
  await page.reload()
  await expect(person.preview).toContainText('Demo')
  expect(asked, 'asked for again on a second visit').toBe(count)

  await page.goto('/')
  await page.getByRole('button', { name: /Alice/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await page.waitForURL('**/login*')
  await expect.poll(kept).toBe(0)
})
