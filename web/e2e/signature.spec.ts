/** What shows while you fill in a function's arguments. */
import { expect, type Person, test } from './support/fixtures.ts'

const popup = ({ page }: Person) => page.locator('.cm-lsp-signature-tooltip')

/** Asks for it until the language server, a large download, has started. */
async function askFor(person: Person) {
  await expect(async () => {
    await person.goToEndOf(7)
    await person.page.keyboard.press('ArrowLeft')
    await person.page.keyboard.press('Control+Shift+Space')
    await expect(popup(person)).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 90_000 })
}

const FILE = { 'main.typ': `${'\n'.repeat(6)}#table(columns: 2, align: center, )` }

test("a function's parameters don't cover the panels beside the editor", async ({ startSession }) => {
  const [alice] = await startSession(FILE, 'Alice')
  await alice.open('main.typ')
  // The second is narrower than the popup would like to be.
  for (const width of [1400, 900]) {
    await alice.page.setViewportSize({ width, height: 850 })
    await askFor(alice)
    const editor = (await alice.page.locator('.cm-editor').boundingBox())!
    await expect
      .poll(async () => {
        const box = (await popup(alice).boundingBox())!
        return box.x >= editor.x - 1 && box.x + box.width <= editor.x + editor.width + 1
      })
      .toBe(true)
    await alice.page.keyboard.press('Escape')
  }
})

test("a function's parameters close on Escape and on a click outside the editor", async ({ startSession }) => {
  const [alice] = await startSession(FILE, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await askFor(alice)
  await page.keyboard.press('Escape')
  await expect(popup(alice)).toHaveCount(0)

  // Also when the answer is still on its way.
  await page.keyboard.press('Control+Shift+Space')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(1_000)
  await expect(popup(alice)).toHaveCount(0)

  await askFor(alice)
  await page.getByText('Files', { exact: true }).click()
  await expect(popup(alice)).toHaveCount(0)

  // It still works after being closed.
  await askFor(alice)
})

test("a function's parameters can be scrolled and copied from", async ({ startSession }) => {
  const [alice] = await startSession(FILE, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await askFor(alice)
  await popup(alice).hover()
  await page.mouse.wheel(0, 60)
  await expect.poll(() => popup(alice).evaluate((e) => e.scrollTop)).toBeGreaterThan(0)

  await popup(alice).dblclick()
  await expect.poll(() => page.evaluate(() => getSelection()!.toString().trim())).not.toBe('')
  await expect(popup(alice)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popup(alice)).toHaveCount(0)
  await expect(alice.page.locator('.cm-content')).toBeFocused()

  await askFor(alice)
  await popup(alice).click()
  await page.getByText('Files', { exact: true }).click()
  await expect(popup(alice)).toHaveCount(0)
})
