// A file is the same one whatever it is called: its tab, undo, preview and checkbox stay with it.
import { expect, LOADING, type Person, test, tick } from './support/fixtures.ts'
import type { Server } from './support/server.ts'

const FILES = {
  'main.typ': '= Main\n\nThe first line of a file that is long enough to tell apart.\n\nThe last line of it.\n',
  'other.typ': '= Other\n',
}
const tabs = (person: Person) => person.page.getByRole('tablist', { name: 'Open files' }).getByRole('tab')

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
    await alice.typeAtEndOf(1, ' typed')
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
