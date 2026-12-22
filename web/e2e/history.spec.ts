/** The workspace's history screen, against the real server. */
import type { Page } from '@playwright/test'

import { expect, type Person, test } from './support/fixtures.ts'
import type { Server } from './support/server.ts'

const FILES = {
  'main.typ': '= Handbook\n\nDoors open at 8.\n',
  'chapters/rooms.typ': 'Fifteen rooms.\n',
}

const versions = (page: Page) => page.getByRole('listbox', { name: 'Versions' })
const version = (page: Page, summary: string) => versions(page).getByRole('option', { name: summary })
/** What the chosen entry changed. */
const shown = (page: Page) => page.getByRole('article')

async function openHistory({ page, session }: Person, search = '') {
  await page.goto(`${session.workspacePage}/history${search}`)
  await versions(page).waitFor()
}

async function choose(page: Page, list: string, option: string) {
  await page.getByRole('button', { name: list }).click()
  await page.getByRole('searchbox').fill(option)
  await page.getByRole('option', { name: option, exact: true }).click()
}

/** Pushes files from outside and waits until the server has fetched them. */
async function pushAndSync(server: Server, { page, session }: Person, ...pushes: Record<string, string | null>[]) {
  for (const files of pushes) server.push(session.repo, files)
  const newest = `Change ${Object.keys(pushes.at(-1)!).join(', ')}`
  await expect
    .poll(async () => (await (await page.request.get(`/api${session.workspacePage}/log?limit=1`)).json()).entries[0].summary)
    .toBe(newest)
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => ({ [`${i + 1}.typ`]: `${i + 1}\n` }))

test('the history lists every commit and shows what each one changed', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.commit('Open the doors earlier')
  await bob.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await bob.replace('chapters/teams.typ', 'Eighty teams.\n')
  await bob.commit('Add a room')
  await pushAndSync(server, alice, { 'notes.typ': 'From outside.\n' })

  const { page } = alice
  await page.goto(alice.session.workspacePage)
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'History' }).click()
  await expect(versions(page).getByRole('option')).toHaveCount(4)
  await expect(versions(page)).toContainText('Today')

  // The newest is open, and others open on a click.
  await expect(shown(page)).toContainText('From outside.')
  await version(page, 'Open the doors earlier').click()
  await expect(shown(page)).toContainText('Alice, Today')
  await expect(shown(page)).toContainText('Doors open at 8.')
  await expect(shown(page)).toContainText('Doors open at 7.')
  await version(page, 'Add a room').click()
  await expect(shown(page)).toContainText('Fifteen rooms.')
  await expect(shown(page)).toContainText('Sixteen rooms.')
  await expect(shown(page)).toContainText('Eighty teams.')

  // The address keeps what is open.
  await page.reload()
  await expect(shown(page)).toContainText('Eighty teams.')
})

test('the history can be narrowed to a file, a folder or a person', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= Handbook\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Edit both')
  await bob.replace('main.typ', '= The handbook\n')
  await bob.commit('Retitle')
  await pushAndSync(server, alice, { 'notes.typ': 'From outside.\n' })

  const { page } = alice
  const options = versions(page).getByRole('option')
  await openHistory(alice)
  await choose(page, 'Files', 'chapters/')
  await expect(options).toHaveCount(2)
  await expect(version(page, 'Edit both')).toBeVisible()
  // The files asked about are open, the others only listed.
  await expect(shown(page)).toContainText('Sixteen rooms.')
  await expect(shown(page).getByRole('button', { name: 'main.typ', exact: true })).toHaveAttribute('aria-expanded', 'false')

  await choose(page, 'Files', 'main.typ')
  await expect(options).toHaveCount(3)
  await choose(page, 'People', 'Bob')
  await expect(options).toHaveCount(1)
  await expect(version(page, 'Retitle')).toBeVisible()
  await choose(page, 'Files', 'chapters/')
  await page.getByRole('button', { name: 'Show everything' }).click()
  await expect(options).toHaveCount(4)
  await choose(page, 'People', 'Outsider')
  await expect(options).toHaveCount(2)

  // A link to one file's history, as the clock above it makes.
  await openHistory(alice, '?path=main.typ')
  await expect(options).toHaveCount(3)
})

test('text that a restore replaced is in the history', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")
  await alice.discard('main.typ')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Saved copy of main.typ').click()
  await expect(shown(page)).toContainText('Replaced by Alice')
  await expect(shown(page)).toContainText("Bob's draft.")
})

test("a deleted file and a file's earlier names can be found", async ({ startSession, server }) => {
  const others = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`${String(i).padStart(2, '0')}.typ`, `${i}\n`]))
  const draft = 'Bring a pencil.\nBring an eraser.\nBring a ruler.\n'
  const [alice] = await startSession({ ...FILES, ...others, 'z-draft.typ': draft }, 'Alice')
  await alice.rename('z-draft.typ', 'final.typ')
  await alice.commit('Rename the draft')
  await pushAndSync(server, alice, { 'chapters/rooms.typ': null })

  const { page } = alice
  await openHistory(alice)
  await choose(page, 'Files', 'chapters/')
  await expect(version(page, 'Change chapters/rooms.typ')).toBeVisible()

  // The rename is Alice's, so it isn't in the list, and the draft still opens.
  await choose(page, 'Files', 'final.typ')
  await choose(page, 'People', 'Outsider')
  await expect(versions(page).getByRole('option')).toHaveCount(1)
  await expect(shown(page)).toContainText('Bring a pencil.')
})

test('a link to an old saved copy opens it', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")
  await alice.discard('main.typ')

  const { page } = alice
  await openHistory(alice)
  // The newest is open already, and only a choice goes into the address.
  await version(page, 'Change main.typ, chapters/rooms.typ').click()
  await version(page, 'Saved copy of main.typ').click()
  await expect(shown(page)).toContainText("Bob's draft.")
  // Commits are timed by the second, and these have to come after it.
  await page.waitForTimeout(1100)
  await pushAndSync(server, alice, ...numbered(51))
  await page.reload()
  await expect(version(page, 'Change 51.typ')).toBeVisible()
  await expect(version(page, 'Saved copy of main.typ')).toHaveCount(0)
  await expect(shown(page)).toContainText("Bob's draft.")
})

test('older versions load as the list is scrolled', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await pushAndSync(server, alice, ...numbered(60))

  const { page } = alice
  await openHistory(alice)
  const first = version(page, 'Change main.typ, chapters/rooms.typ')
  await expect(first).toBeHidden()
  await expect(async () => {
    await versions(page).hover()
    await page.mouse.wheel(0, 5000)
    await expect(first).toBeInViewport({ timeout: 500 })
  }).toPass()
  await first.click()
  await expect(shown(page)).toContainText('Fifteen rooms.')
})

test('a file is restored from the history, and what it replaced is kept', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= New\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Change main.typ, chapters/rooms.typ').click()
  const restore = shown(page).getByRole('button', { name: 'Restore file main.typ' })
  await expect(restore).toBeEnabled()

  // Someone edits the file while this version is being looked at.
  await bob.replace('main.typ', "Bob's draft.\n")
  await restore.click()
  const warning = page.getByRole('alertdialog', { name: 'Replace newer edits?' })
  await expect(warning).toContainText('Bob edited main.typ')
  await warning.getByRole('button', { name: 'Cancel' }).click()
  expect(await alice.savedText('main.typ')).toBe("Bob's draft.\n")

  await restore.click()
  await warning.getByRole('button', { name: 'Restore file' }).click()
  await expect(page.getByText('Restored main.typ')).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe(FILES['main.typ'])
  expect(await alice.savedText('chapters/rooms.typ')).toBe('Sixteen rooms.\n')

  // Bob's text is in the list, and can be put back the same way.
  await version(page, 'Saved copy of main.typ').click()
  await expect(shown(page)).toContainText("Bob's draft.")
  await shown(page).getByRole('button', { name: 'Restore file' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toBe("Bob's draft.\n")
})

test("the clock above a file opens the file's history", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('chapters/rooms.typ', 'Twelve rooms.\n')
  await alice.commit('Count the rooms')
  await alice.open('main.typ')

  const { page } = alice
  await page.getByRole('button', { name: 'File history' }).click()
  await expect(page).toHaveURL((url) => url.pathname === `${alice.session.workspacePage}/history` && url.searchParams.get('path') === 'main.typ')
  await expect(version(page, 'Change main.typ, chapters/rooms.typ')).toBeVisible()
  await expect(version(page, 'Count the rooms')).toHaveCount(0)
})

test('the whole workspace is restored without committing it', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= New\n')
  await alice.replace('extra.typ', 'Extra.\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Change main.typ, chapters/rooms.typ').click()
  await shown(page).getByRole('button', { name: 'Restore whole workspace' }).click()
  await page.getByRole('alertdialog', { name: 'Restore the whole workspace?' }).getByRole('button', { name: 'Restore workspace' }).click()
  await expect(page.getByText('Restored the whole workspace')).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe(FILES['main.typ'])
  await expect(version(page, 'Saved copy of extra.typ')).toBeVisible()
  // Nothing was committed.
  await expect(versions(page).getByRole('option', { name: 'Rewrite' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Open workspace' }).click()
  await expect(page).toHaveURL((url) => url.pathname === alice.session.workspacePage)
})

test("others' edits are not replaced unasked when their times can't be read", async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")

  const { page } = alice
  await page.route('**/edits?*', (route) => route.fulfill({ status: 500, json: { error: 'Broken' } }))
  await openHistory(alice)
  const restore = shown(page).getByRole('button', { name: 'Restore file main.typ' })
  await expect(restore).toBeEnabled()
  await restore.click()
  await expect(page.getByRole('alertdialog', { name: 'Replace newer edits?' })).toContainText('Bob edited main.typ')
  expect(await alice.savedText('main.typ')).toBe("Bob's draft.\n")
})

test('restoring one file still warns about newer edits to the others', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= New\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Change main.typ, chapters/rooms.typ').click()
  const restore = (file: string) => shown(page).getByRole('button', { name: `Restore file ${file}` })
  await expect(restore('main.typ')).toBeEnabled()
  await bob.replace('chapters/rooms.typ', "Bob's rooms.\n")

  await restore('main.typ').click()
  await expect(page.getByText('Restored main.typ')).toBeVisible()
  await expect(version(page, 'Saved copy of main.typ')).toBeVisible()
  await restore('chapters/rooms.typ').click()
  await expect(page.getByRole('alertdialog', { name: 'Replace newer edits?' })).toContainText('Bob edited chapters/rooms.typ')
  expect(await alice.savedText('chapters/rooms.typ')).toBe("Bob's rooms.\n")
})

test('a settled conflict keeps both originals, and either can be restored', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  server.push(alice.session.repo, { 'main.typ': '= Handbook\n\nDoors open at 9.\n' })
  await alice.settle('main.typ', 'theirs')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Settle the time')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Settle the time').click()
  const ours = shown(page).getByRole('group', { name: 'Alice' })
  const theirs = shown(page).getByRole('group', { name: 'Outsider' })
  await expect(shown(page)).toContainText('Doors open at 7.')
  await expect(shown(page).getByText('Doors open at 9.')).toHaveCount(2)
  await expect(shown(page)).toContainText('Committed result')

  await ours.getByRole('button', { name: 'Restore this' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toContain('Doors open at 7.')
  await theirs.getByRole('button', { name: 'Restore this' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toContain('Doors open at 9.')
})

test("every conflict a commit settled is shown when filtered to one file, also where main's deletion was kept", async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  server.push(alice.session.repo, { 'main.typ': '= Handbook\n\nDoors open at 9.\n', 'chapters/rooms.typ': null })
  await alice.settle('main.typ', 'mine')
  await alice.settle('chapters/rooms.typ', 'theirs')
  await alice.commit('Settle both')

  const { page } = alice
  await openHistory(alice)
  await choose(page, 'Files', 'main.typ')
  await version(page, 'Settle both').click()
  await expect(shown(page).getByRole('button', { name: 'Restore file main.typ' })).toBeEnabled()
  await shown(page).getByRole('button', { name: 'chapters/rooms.typ Resolved a conflict' }).click()
  const ours = shown(page).getByRole('group', { name: 'Alice' }).last()
  await expect(ours).toBeVisible()
  await expect(shown(page).getByRole('button', { name: 'Restore file chapters/rooms.typ' })).toHaveCount(0)
  await ours.getByRole('button', { name: 'Restore this' }).click()
  await expect(page.getByText('Restored chapters/rooms.typ')).toBeVisible()
  expect(await alice.savedText('chapters/rooms.typ')).toBe('Sixteen rooms.\n')
})

test('the whole workspace can be browsed as it was, with its preview', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Zoo guide.\n#include "part.typ"\n', 'part.typ': 'Sixteen badgers.\n' }, 'Alice')
  await alice.replace('part.typ', 'Forty otters.\n')
  await alice.commit('Swap the animals')

  const { page } = alice
  await openHistory(alice)
  await version(page, 'Change main.typ, part.typ').click()
  await shown(page).getByRole('button', { name: 'Browse this version' }).click()

  const preview = page.locator('.typst-pages')
  await expect(preview).toContainText('badgers', { timeout: 60_000 })
  await expect(preview).not.toContainText('otters')

  await page.getByRole('row', { name: 'part.typ' }).click()
  const editor = page.locator('.cm-content')
  await expect(editor).toContainText('Sixteen badgers.')
  await expect(preview).toContainText('Zoo guide.')
  await editor.click()
  await page.keyboard.type('Changed ')
  await expect(editor).toHaveText('Sixteen badgers.')
  expect(await alice.savedText('part.typ')).toBe('Forty otters.\n')

  await page.getByRole('button', { name: 'Back to history' }).click()
  await expect(shown(page)).toHaveAccessibleName('Change main.typ, part.typ')

  const location = page.getByRole('navigation', { name: 'Location' })
  await shown(page).getByRole('button', { name: 'Browse this version' }).click()
  await location.getByRole('link', { name: 'History' }).click()
  await expect(shown(page)).toHaveAccessibleName('Change main.typ, part.typ')
  await location.getByRole('link').last().click()
  await expect(page).toHaveURL(new RegExp(`${alice.session.workspacePage}$`))
})

test("an old file that doesn't compile doesn't show another file's pages", async ({ startSession }) => {
  const [alice] = await startSession({ 'good.typ': 'Sixteen badgers.\n', 'broken.typ': '#include "gone.typ"\n' }, 'Alice')

  const { page } = alice
  await openHistory(alice)
  await shown(page).getByRole('button', { name: 'Browse this version' }).click()
  await page.getByRole('row', { name: 'good.typ' }).click()
  const preview = page.locator('.typst-pages')
  await expect(preview).toContainText('badgers', { timeout: 60_000 })
  await page.getByRole('row', { name: 'broken.typ' }).click()
  await expect(page.getByText('1 error', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('row', { name: 'broken.typ' }).getByRole('img', { name: 'Has errors' })).toBeVisible()
  await expect(page.locator('.cm-lintRange-error')).toHaveText('"gone.typ"')
  await expect(preview).not.toContainText('badgers')
})

test('a narrow window still has room for what can be done with a version', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await page.setViewportSize({ width: 390, height: 800 })
  await openHistory(alice)
  for (const name of ['Browse this version', 'Restore whole workspace', 'Restore file main.typ']) {
    await expect(shown(page).getByRole('button', { name })).toBeInViewport({ ratio: 1 })
  }
})

test('an older version can be chosen and read in a short window', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.commit('Add the doors')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 8.\n')
  await alice.commit('Open later')

  const { page } = alice
  await page.setViewportSize({ width: 667, height: 270 })
  await openHistory(alice)
  await expect(version(page, 'Open later')).toBeInViewport({ ratio: 1 })
  await version(page, 'Add the doors').click()
  await expect(shown(page).getByRole('heading', { name: 'Add the doors' })).toBeVisible()
  await shown(page).getByText('Doors open at 7.').scrollIntoViewIfNeeded()
  await expect(shown(page).getByText('Doors open at 7.')).toBeInViewport({ ratio: 1 })
})
