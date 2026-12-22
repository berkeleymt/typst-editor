/** Vim keys. */
import { expect, test } from './support/fixtures.ts'

// The accent popup itself can't be tested: it belongs to macOS, which shows it only where text can be typed.
test('on a Mac, only insert mode is a place to type', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
  await alice.useVim()
  await alice.open('main.typ')
  const content = page.locator('.cm-content')
  await content.click()
  await expect(content).toHaveAttribute('contenteditable', 'false')
  await expect(content).toBeFocused()

  await page.keyboard.press('g')
  await page.keyboard.press('g')
  await page.keyboard.press('0')
  await page.keyboard.press('j')
  await page.keyboard.press('i')
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.type('new ')
  await page.keyboard.press('Escape')
  await expect(content).toHaveAttribute('contenteditable', 'false')
  await expect(content).toBeFocused()
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect.poll(() => alice.savedText('main.typ')).toBe('one\nnew two\nthre')
  await page.keyboard.type('ihi')
  await expect.poll(() => alice.savedText('main.typ')).toBe('one\nnew two\nthrhie')
})
