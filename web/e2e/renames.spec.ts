// A file is the same one whatever it is called: its tab, undo, preview and checkbox stay with it.
import { expect, LOADING, type Person, test, tick } from './support/fixtures.ts'
import type { Server } from './support/server.ts'

const FILES = {
  'main.typ': '= Main\n\nThe first line of a file that is long enough to tell apart.\n\nThe last line of it.\n',
  'other.typ': '= Other\n',
}
const tabs = (person: Person) => person.page.getByRole('tab')

const ways: Record<string, (bob: Person, server: Server) => Promise<void>> = {
  'by a colleague': async (bob) => {
    await bob.rename('main.typ', 'chapters/intro.typ')
  },
  'in Git, outside the editor': async (bob, server) => {
    server.push(bob.session.repo, { 'main.typ': null, 'chapters/intro.typ': FILES['main.typ'] })
  },
}

for (const [how, rename] of Object.entries(ways)) {
  test(`a file renamed ${how} keeps its tab, undo, preview and checkbox`, async ({ startSession, server }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    const { page } = alice
    await bob.open('other.typ')
    await alice.open('main.typ')
    await alice.insertAtEndOf(1, ' typed')
    await expect.poll(() => alice.savedText('main.typ')).toContain('= Main typed')
    await expect(alice.preview).toContainText('Main typed', LOADING)
    await page.getByRole('button', { name: 'Keep previewing this file' }).click()
    await alice.replace('other.typ', '= Other changed\n')
    const panel = await alice.openChanges()
    await tick(panel, 'main.typ')
    await page.keyboard.press('Escape')
    await expect(tabs(alice)).toHaveText([/main\.typ/])

    await rename(bob, server)
    await expect(tabs(alice)).toHaveText([/intro\.typ/])
    await expect(page).toHaveURL(/chapters\/intro\.typ/)
    await expect(alice.content).toContainText('= Main typed')

    await alice.openChanges()
    await expect(panel.getByRole('checkbox', { name: 'chapters/intro.typ', exact: true })).not.toBeChecked()
    await expect(panel.getByRole('checkbox', { name: 'other.typ', exact: true })).toBeChecked()
    await page.keyboard.press('Escape')

    await alice.switchTo('other.typ')
    await expect(alice.preview).toContainText('Main typed')
    await alice.switchTo('chapters/intro.typ')
    await alice.undo()
    await expect.poll(() => alice.savedText('chapters/intro.typ')).toBe(FILES['main.typ'])
    await expect(alice.preview).not.toContainText('typed', LOADING)

    await page.reload()
    await expect(alice.content).toContainText('= Main')
    await expect(page).toHaveURL(/chapters\/intro\.typ/)
  })
}

test('two files that swap names keep their tabs and what undo takes back', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'First', 'b.typ': 'Second', 'c.typ': 'Third' }, 'Alice', 'Bob')
  await bob.open('c.typ')
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.fileRow('b.typ').dblclick()
  await alice.fileRow('a.typ').dblclick()
  await expect(tabs(alice)).toHaveCount(2)
  await expect.poll(() => alice.savedText('a.typ')).toBe('First!')
  await bob.rename('a.typ', 'tmp.typ')
  await bob.rename('b.typ', 'a.typ')
  await bob.rename('tmp.typ', 'b.typ')
  await expect(alice.page).toHaveURL(/\/b\.typ/)
  await expect(tabs(alice)).toHaveCount(2)
  await expect(alice.content).toHaveText('First!')
  await alice.undo()
  await expect.poll(() => alice.savedText('b.typ')).toBe('First')
  expect(await alice.savedText('a.typ')).toBe('Second')
})

test("the default branch's file opens after an uncommitted rename to its name", async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': 'First', 'b.typ': 'Second', 'c.typ': 'Third' }, 'Alice', 'Bob')
  await alice.open('c.typ')
  await bob.remove('b.typ')
  await bob.rename('a.typ', 'b.typ')
  await expect(alice.fileRow('a.typ')).toHaveCount(0)
  await alice.chooseFromMore('Stop editing')
  for (const [path, text] of [['b.typ', 'Second'], ['a.typ', 'First']]) {
    await alice.fileRow(path).click()
    await expect(alice.preview).toContainText(text, LOADING)
    await expect(alice.page).toHaveURL(new RegExp(`/${path}`))
  }
})

test('a commit warns about a document that a rename breaks, also if the file was checked before', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'poster.typ': '#import "style.typ": size\n#size', 'style.typ': '#let size = 1' }, 'Alice', 'Bob')
  await alice.open('poster.typ')
  await alice.replace('style.typ', '#let size = 2')
  const checked = alice.page.waitForResponse((response) => response.url().endsWith('/check'))
  const panel = await alice.openChanges()
  await checked
  const warning = panel.getByRole('button', { name: /won’t compile$/ })
  await expect(warning).toHaveCount(0)
  await bob.rename('style.typ', 'theme.typ')
  await expect(warning).toHaveText('1 file won’t compile')
})

test('a file chosen in the changes is not scrolled back to once it was renamed', async ({ startSession }) => {
  const long = (name: string) => Array.from({ length: 80 }, (_, i) => `${name} ${i}\n`).join('')
  const [alice, bob] = await startSession({ 'a.typ': 'A', 'z.typ': 'Z' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('a.typ')
  await bob.replace('a.typ', long('first'))
  await bob.replace('z.typ', long('last'))
  const panel = await alice.openChanges()
  await panel.getByRole('row', { name: 'a.typ' }).click()
  await page.getByRole('textbox', { name: 'Uncommitted changes' }).waitFor()
  await bob.rename('a.typ', 'intro.typ')
  await expect(page.getByText('intro.typ').first()).toBeVisible()
  const line = page.locator('.cm-line', { hasText: 'last 40' })
  await page.getByRole('textbox', { name: 'Uncommitted changes' }).hover()
  await expect(async () => {
    await page.mouse.wheel(0, 300)
    await expect(line).toBeInViewport({ timeout: 500 })
  }).toPass()
  await bob.replace('zoo.typ', 'New')
  await expect(page.getByText('zoo.typ').first()).toBeAttached()
  await expect(line).toBeInViewport()
})

test('the preview is kept on a renamed file after a reload that only reads', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await alice.fileRow('other.typ').click()
  await expect(alice.preview).toContainText('Main', LOADING)
  // Stopping in another window has this one only read once it reloads.
  const other = await page.context().newPage()
  await other.goto(page.url())
  await other.getByRole('button', { name: 'More', exact: true }).click()
  await other.getByRole('menuitem', { name: 'Stop editing' }).click()
  await expect(other.getByText('Read only')).toBeVisible()
  await other.close()
  await bob.rename('main.typ', 'intro.typ')
  await expect(alice.fileRow('intro.typ')).toBeVisible()
  await page.reload()
  await expect(alice.fileRow('main.typ')).toBeVisible()
  await expect(alice.preview).toContainText('Main', LOADING)
})

test('the preview is kept on a file whose rename is committed while only reading', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await alice.fileRow('other.typ').click()
  await alice.chooseFromMore('Stop editing')
  await bob.rename('main.typ', 'intro.typ')
  await bob.commit('Rename')
  await page.reload()
  await expect(alice.fileRow('intro.typ')).toBeVisible()
  await expect(alice.preview).toContainText('Main', LOADING)
})

test('going back while only reading opens a file by its name in the branch', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'third.typ': 'Third' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('other.typ')
  await alice.chooseFromMore('Stop editing')
  await bob.rename('main.typ', 'intro.typ')
  await page.reload()
  await alice.fileRow('main.typ').click()
  await expect(page).toHaveURL(/main\.typ/)
  await alice.content.getByText('The last line of it.').click()
  await alice.fileRow('third.typ').click()
  await expect(page).toHaveURL(/third\.typ/)
  await expect(page.getByRole('tab', { name: 'main.typ' })).toHaveCount(0)
  await page.keyboard.press('Control+Alt+-')
  await expect(page).toHaveURL(/main\.typ/)
  await expect(alice.preview).toContainText('Main', LOADING)
})
