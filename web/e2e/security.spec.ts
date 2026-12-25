/** What a document or another person can make the editor do or show. */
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

test('signing out leaves no document text in the browser', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Secret problem\n' }, 'Alice')
  const { page } = alice
  const kept = () =>
    page.evaluate(async () => [
      ...Object.keys(localStorage).filter((key) => /:(doc|unsent|kept|main|sending|folders):/.test(key)),
      ...(await indexedDB.databases()).map(({ name }) => name),
      ...(await (await caches.open('typst-editor-workspaces')).keys()).map(({ url }) => url),
    ])
  await alice.replace('main.typ', 'New problem\n')
  await alice.open('main.typ')
  const others = [await alice.openTab(), await alice.openTab()]
  for (const tab of others) await tab.open('main.typ')
  // One tab has text that reached nobody. The others can't know.
  const [idle, typing] = others
  // It has shown an earlier version too.
  await typing.page.getByRole('button', { name: 'File history' }).click()
  await typing.page.getByRole('row', { name: /^Change main\.typ/ }).click()
  await typing.page.getByRole('link', { name: 'Open changes' }).click()
  await expect(typing.page.getByText('Secret problem').first()).toBeVisible()
  const earlier = typing.page.url()
  await typing.page.evaluate((url) => window.history.pushState({}, '', url), alice.session.page('main.typ'))
  await typing.content.waitFor()
  await typing.page.evaluate(() => (WebSocket.prototype.send = () => {}))
  await typing.typeAtEndOf(1, ' More.')

  await page.goto('/')
  await page.getByRole('button', { name: /Alice/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await page.waitForURL('**/login*')
  await idle.page.waitForURL('**/login*')
  await expect.poll(kept).toEqual([])
  await expect(typing.page.getByText('You were signed out.')).toBeVisible()
  await expect(typing.content).toContainText('More.')
  await typing.page.evaluate((url) => window.history.pushState({}, '', url), earlier)
  await expect(typing.content).toBeHidden()
  await typing.page.waitForTimeout(500)
  await expect(typing.page.getByText('Secret problem')).toHaveCount(0)
})

test('signing out asks before losing text that was not sent', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.evaluate(() => (WebSocket.prototype.send = () => {}))
  await alice.typeAtEndOf(1, ' unsent')
  // Without loading a page, which would send it.
  await page.evaluate(() => window.history.pushState({}, '', '/'))
  const signOut = async () => {
    await page.getByRole('button', { name: /Alice/ }).click()
    await page.getByRole('menuitem', { name: 'Sign out' }).click()
  }
  page.once('dialog', (dialog) => dialog.dismiss())
  await signOut()
  await expect(page.getByRole('button', { name: /Alice/ })).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await signOut()
  await page.waitForURL('**/login*')
})

test("a cursor carries its person's name, whatever their browser says", async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Hello\n' }, 'Alice', 'Bob')
  await bob.page.route('**/api/me', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), name: 'Oliver' } })
  })
  await alice.open('main.typ')
  await bob.open('main.typ')
  const claimed = () => bob.page.evaluate(async () => ((await (await fetch('/api/me')).json()) as { name: string }).name)
  expect(await claimed()).toBe('Oliver')
  await bob.goToEndOf(1)
  const label = alice.page.locator('.cm-ySelectionInfo')
  await expect(label).toHaveCount(1)
  const name = ((await (await bob.page.context().request.get('/api/me')).json()) as { name: string }).name
  await expect(label).toHaveText(name)
})

test('signing in never sends anyone to another site', async ({ signIn, baseURL }) => {
  const { page } = await signIn('Alice')
  for (const path of ['//example.org/', '/\\example.org/', '/\t/example.org/', '/\n/example.org/']) {
    await page.goto(`/auth/login?return_to=${encodeURIComponent(path)}`)
    expect(new URL(page.url()).origin, JSON.stringify(path)).toBe(new URL(baseURL!).origin)
  }
})
