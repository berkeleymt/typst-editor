/** Completions, documentation and definitions where several files are one text: the changes and search results. */
import { canType, withoutNames, expect, LOADING, test, type Person } from './support/fixtures.ts'

const LIB = '#let zebra-one = 1\n/// Greets someone.\n#let greet(name, loud: false) = [Hello #name]\n'
const FILES = { 'a.typ': '#import "lib.typ": *\nFirst\n', 'b.txt': 'Notes\n', 'c.typ': '#import "lib.typ": *\n#greet("Ann")\nThird\n', 'lib.typ': '#let old = 1\n' }

async function openChanges({ page, session }: Person, files: Record<string, string>) {
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
  const [first] = Object.keys(files)
  await page.goto(`${new URL(page.url()).pathname}?file=${first}&changes=${first}`)
  for (const path of Object.keys(files)) await expect(page.getByRole('link', { name: `Edit file ${path}` })).toBeVisible()
  await expect(page.getByText('Loading…')).toHaveCount(0)
  await expect.poll(() => canType(page)).toBe(true)
}
const line = ({ page }: Person, text: string) => page.locator('.cm-line').getByText(text, { exact: true })
const shown = async ({ page }: Person) => (await page.locator('.cm-line').allTextContents()).map(withoutNames)

test('names complete, are explained and open where they are defined, in each file of the changes', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'x\n', 'b.txt': 'x\n', 'c.typ': 'x\n', 'lib.typ': 'x\n', 'other.typ': '#let far = 2\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { ...FILES, 'c.typ': `#import "other.typ": *\n${FILES['c.typ']}#far\n`, 'lib.typ': LIB })
  const options = page.locator('.cm-tooltip-autocomplete')
  await expect(async () => {
    await line(alice, 'Third').click()
    await page.keyboard.press('End')
    await page.keyboard.type(' #zeb')
    try {
      await expect(options).toContainText('zebra-one', { timeout: 5_000 })
    } catch (error) {
      for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
      throw error
    }
  }).toPass(LOADING)
  // The list stays while more is typed, also when the changes are compared again.
  await page.keyboard.type('ra')
  await expect(options).toContainText('zebra-one')
  await page.waitForTimeout(300)
  await page.keyboard.press('Enter')
  await expect.poll(() => shown(alice)).toContain('Third #zebra-one')

  // A name that is only typed in another file here.
  await line(alice, 'First').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' #zeb')
  await expect(options).toContainText('zebra-one')
  // Enter is a line break for a moment after the list opens.
  await page.waitForTimeout(300)
  await page.keyboard.press('Enter')
  await expect.poll(() => shown(alice)).toContain('First #zebra-one')
  await expect.poll(() => alice.savedText('a.typ')).toContain('First #zebra-one\n')

  // Not in one that isn't Typst.
  await line(alice, 'Notes').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' #zeb')
  await page.waitForTimeout(700)
  await expect(options).toHaveCount(0)

  await page.locator('.cm-line', { hasText: '#greet("Ann")' }).getByText('greet').hover()
  await expect(page.locator('.cm-docs')).toContainText('Greets someone.')
  await page.mouse.move(0, 0)

  await line(alice, 'Third #zebra-one').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' #greet(')
  await expect(page.locator('.cm-lsp-signature-tooltip')).toContainText('loud')
  await page.keyboard.press('Escape')

  await page.locator('.cm-line', { hasText: '#greet("Ann")' }).getByText('greet').click()
  await page.keyboard.press('F12')
  await expect(page.locator('.cm-activeLine')).toContainText('#let greet(name')
  // One that isn't shown here opens by itself.
  await page.locator('.cm-line', { hasText: '#far' }).getByText('far').click()
  await page.keyboard.press('F12')
  await expect(page.getByRole('textbox', { name: 'other.typ' }).or(page.locator('.cm-line').filter({ hasText: '#let far = 2' }))).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Uncommitted changes' })).toHaveCount(0)
})

test('names complete in search results, with what was typed in a line that is not shown', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': `#let zebra-near = 1\n${'Row\n'.repeat(9)}Walrus one\n`, 'c.typ': 'Walrus two\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await page.keyboard.press('ControlOrMeta+Shift+f')
  await page.keyboard.type('Walrus')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(page.locator('.cm-diff-header')).toHaveCount(2)
  const options = page.locator('.cm-tooltip-autocomplete')
  await expect(async () => {
    await page.keyboard.press('Escape')
    await line(alice, 'Walrus one').click()
    await page.keyboard.press('End')
    await page.keyboard.type(' #zeb')
    try {
      await expect(options).toContainText('zebra-near', { timeout: 5_000 })
    } finally {
      for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
    }
  }).toPass(LOADING)
  await bob.open('a.typ')
  await bob.typeAtEndOf(1, '\n#let zebra-new = 2')
  await expect.poll(() => bob.savedText('a.typ')).toContain('zebra-new')
  await line(alice, 'Walrus one').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' #zebra-n')
  await expect(options).toContainText('zebra-new')
})

test('file names complete below a removed line, and definitions are found after another emoji', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '#image(\n  "old.png",\n)\n', 'b.typ': 'x\n', 'new.png': 'x' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': '#image(\n  "ne",\n)\n', 'b.typ': `${'Row of words\n'.repeat(100)}😀 #let value = 1\n#value\n` })
  await line(alice, '  "ne",').click()
  await page.keyboard.press('End')
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('w')
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('new.png')
  await page.keyboard.press('Escape')

  const defined = page.locator('.cm-line').filter({ hasText: '#let' })
  const goThere = async () => {
    await expect(async () => {
      await line(alice, '#value').click()
      await page.keyboard.press('F12')
      await expect(page.locator('.cm-activeLine')).toContainText('#let', { timeout: 5_000 })
    }).toPass(LOADING)
    await page.keyboard.insertText('_')
  }
  await goThere()
  await expect(defined).toHaveText('😀 #let _value = 1')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.insertText('😁')
  await goThere()
  await expect(defined).toHaveText('😁 #let _value = 1')
})
