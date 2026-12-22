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

  // The character after `f` can come from an input method, which needs a place to type.
  await page.keyboard.press('f')
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.press('q')
  await expect(content).toHaveAttribute('contenteditable', 'false')

  // The browser's own menu needs one too, to have Paste in it.
  await content.click({ button: 'right' })
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('$')
  await expect(content).toHaveAttribute('contenteditable', 'false')

  await page.keyboard.type('ihi')
  await expect.poll(() => alice.savedText('main.typ')).toBe('one\nnew two\nthrhie')
})

test('an iPad, which says it is a Mac, keeps a place to type for its keyboard', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one' }, 'Alice')
  const { page } = alice
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
  })
  await alice.useVim()
  await alice.open('main.typ')
  const content = page.locator('.cm-content')
  await content.click()
  await page.keyboard.press('l')
  await expect(content).toHaveAttribute('contenteditable', 'true')
})
