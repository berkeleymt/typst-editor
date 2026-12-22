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

test('read only text shows the cursor only with vim keys on', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await alice.discardSession()
  await page.goto(alice.session.page('main.typ'))
  await page.locator('.cm-line').nth(1).click()
  const shownCursors = page.locator('.cm-cursor, .cm-fat-cursor').filter({ visible: true })
  const colorOf = (line: number) =>
    page.locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: String(line), visible: true }).evaluate((number) => getComputedStyle(number).color)
  await expect(page.locator('.cm-activeLineGutter').filter({ hasText: '2' })).toBeVisible()
  await expect(shownCursors).toHaveCount(0)
  expect(await colorOf(2)).toBe(await colorOf(1))

  await alice.toggleVim()
  await page.locator('.cm-line').nth(1).click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  await expect(block).toBeVisible()
  await expect(block).toHaveText('t')
  await page.keyboard.press('k')
  await expect(block).toHaveText('o')
  expect(await colorOf(1)).not.toBe(await colorOf(2))

  await page.keyboard.press('x')
  expect(await alice.text()).toBe('one\ntwo\nthree')

  await alice.toggleVim()
  await expect(shownCursors).toHaveCount(0)
  expect(await colorOf(2)).toBe(await colorOf(1))
})

test('the letter under the cursor stays put while a command waits for more keys', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await page.locator('.cm-line').nth(1).click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  await expect(block).toHaveText('t')
  const heightOf = () => block.evaluate((cursor) => cursor.getBoundingClientRect().height)
  const letterTop = () =>
    block.evaluate((cursor) => {
      const letter = document.createRange()
      letter.selectNodeContents(cursor)
      return letter.getBoundingClientRect().top
    })
  const textTop = await page.locator('.cm-line').nth(1).evaluate((line) => {
    const text = document.createRange()
    text.selectNodeContents(line)
    return text.getBoundingClientRect().top
  })
  const height = await heightOf()
  expect(Math.abs((await letterTop()) - textTop)).toBeLessThan(0.5)

  for (const key of ['c', 'r']) {
    await page.keyboard.press(key)
    await expect.poll(heightOf).toBeLessThan(height)
    expect(Math.abs((await letterTop()) - textTop)).toBeLessThan(0.5)
    await page.keyboard.press('Escape')
    await expect.poll(heightOf).toBe(height)
  }
})

test('the block cursor is as wide on a space as on a letter', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'a b' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  const widthOf = () => block.evaluate((cursor) => cursor.getBoundingClientRect().width)
  await expect(block).toHaveText('a')
  const width = await widthOf()
  expect(width).toBeGreaterThan(0)

  await page.keyboard.press('l')
  await expect.poll(() => block.evaluate((cursor) => cursor.textContent)).toBe(' ')
  expect(await widthOf()).toBeCloseTo(width, 1)
  await page.keyboard.press('c')
  await expect.poll(() => block.evaluate((cursor) => getComputedStyle(cursor).clipPath)).not.toBe('none')
  expect(await widthOf()).toBeCloseTo(width, 1)
})
