/** What a document or a link can make the editor do to whoever opens it. */
import { expect, test } from './support/fixtures.ts'

// Covers the whole page, so any click on the preview lands on it.
const TRAP = (script: string) => `#place(link("${script}", box(width: 100%, height: 100%)))\nAn ordinary page`

test('links in a document never run script for whoever clicks them', async ({ startSession }) => {
  const files = {
    'typst.typ': TRAP(`@typst:window.ran = 'typst'`),
    'javascript.typ': TRAP(`javascript:window.ran = 'javascript'`),
    'web.typ': TRAP('https://example.org/'),
  }
  const [, bob] = await startSession(files, 'Alice', 'Bob')
  const { page } = bob
  for (const path of ['typst.typ', 'javascript.typ']) {
    await bob.open(path)
    const link = page.locator('.typst-pages a').first()
    await link.waitFor()
    await link.click({ force: true })
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => (window as unknown as { ran?: string }).ran), path).toBeUndefined()
    expect(await page.locator('.typst-pages [onclick]').count(), path).toBe(0)
  }
  // Web links still work.
  await bob.open('web.typ')
  await expect(page.locator('.typst-pages a').first()).toHaveAttribute('xlink:href', 'https://example.org/')
  // And letters are drawn: each is a reference to its outline, which takes up space.
  await expect
    .poll(() => page.locator('.typst-pages use').evaluateAll((uses) => uses.filter((use) => use.getBoundingClientRect().width > 0).length))
    .toBeGreaterThan(5)
})

test('signing in never sends anyone to another site', async ({ signIn, baseURL }) => {
  const { page } = await signIn('Alice')
  for (const path of ['//example.org/', '/\\example.org/', '/\t/example.org/', '/\n/example.org/']) {
    await page.goto(`/auth/login?return_to=${encodeURIComponent(path)}`)
    expect(new URL(page.url()).origin, JSON.stringify(path)).toBe(new URL(baseURL!).origin)
  }
})
