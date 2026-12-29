/** The workspace's history, opened from the bottom bar, against the real server. */
import type { Locator, Page } from '@playwright/test'

import { expect, expectText, LOADING, type Person, test } from './support/fixtures.ts'
import type { Server } from './support/server.ts'

const FILES = {
  'main.typ': '= Handbook\n\nDoors open at 8.\n',
  'chapters/rooms.typ': 'Fifteen rooms.\n',
}

const versions = (page: Page) => page.getByRole('grid', { name: 'Commits' })
const version = (page: Page, summary: string) => versions(page).getByRole('row', { name: summary })
/** What the chosen entry changed. */
const shown = (page: Page) => page.getByRole('article')

/** The edits that aren't committed, above the commits. */
const working = (page: Page) => versions(page).getByRole('row', { name: /^(Uncommitted changes|No changes)/ })

const find = (page: Page) => page.getByRole('searchbox', { name: 'Find a commit' })

async function openHistory({ page, session }: Person) {
  await page.goto(session.workspacePage)
  await openList(page)
}

async function openList(page: Page) {
  await page.getByRole('button', { name: /, history$/ }).click()
  await versions(page).waitFor()
}

/** Opens a commit or saved text in a tab. */
async function look(page: Page, summary: string) {
  if (await versions(page).isHidden()) await openList(page)
  await version(page, summary).click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(shown(page)).toHaveAccessibleName(summary)
}

/** Puts the whole file back to the version in the open tab. */
async function restoreFile(page: Page, file: string) {
  await shown(page).getByRole('button', { name: `More actions for ${file}` }).click()
  await page.getByRole('menuitem', { name: 'Restore this version' }).click()
  await confirmRestore(page)
}

const confirmRestore = (page: Page) =>
  page.getByRole('alertdialog', { name: /^Restore this version of / }).getByRole('button', { name: 'Restore file' }).click()

/** Opens a file as it was at a commit. */
async function openAt(alice: Person, summary: string, file: string) {
  const { page } = alice
  await look(page, summary)
  await expect(page.getByRole('button', { name: `${summary}, history` })).toBeVisible()
  await alice.fileRow(file).click()
  await expect(shown(page)).toHaveCount(0)
}

/** Pushes files from outside and waits until the server has fetched them. */
async function pushAndSync(server: Server, { page, session }: Person, ...commits: Record<string, string | null>[]) {
  server.push(session.repo, ...commits)
  const newest = `Change ${Object.keys(commits.at(-1)!).join(', ')}`
  await expect
    .poll(async () => (await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()).entries[0].summary)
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
  await openHistory(alice)
  // Four commits, under the working copy.
  await expect(versions(page).getByRole('row')).toHaveCount(5)
  await look(page, 'Change notes.typ')
  await expect(shown(page)).toContainText('From outside.')
  await look(page, 'Open the doors earlier')
  await expect(shown(page)).toContainText('Alice, Today')
  await expect(shown(page)).toContainText('Doors open at 8.')
  await expect(shown(page)).toContainText('Doors open at 7.')
  await openList(page)
  await version(page, 'Add a room').click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(shown(page)).toHaveAccessibleName('Add a room')
  await expect(shown(page).getByRole('img', { name: '2 added, 1 removed' })).toBeVisible()
  await expect(shown(page).getByRole('img', { name: '1 added, 1 removed' })).toBeVisible()
  await expect(shown(page).getByRole('img', { name: '1 added, 0 removed' })).toBeVisible()
  await expect(shown(page)).toContainText('Fifteen rooms.')
  await expect(shown(page)).toContainText('Sixteen rooms.')
  await expect(shown(page)).toContainText('Eighty teams.')

  // Looking through commits reuses one tab, and a double click keeps it.
  const tabs = page.getByRole('tab')
  await expect(tabs).toHaveText([/Add a room/])
  await tabs.dblclick()
  await look(page, 'Open the doors earlier')
  await expect(tabs).toHaveText([/Add a room/, /Open the doors earlier/])
  await tabs.first().click()
  await expect(shown(page)).toHaveAccessibleName('Add a room')

  // The address keeps what is open.
  await page.reload()
  await expect(shown(page)).toContainText('Eighty teams.')
  await page.goBack()
  await expect(shown(page)).toHaveAccessibleName('Open the doors earlier')
})

test('the blank line drawn with the changes around it is counted, before and after committing', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '= Guide\n\nThank you.\n\nEnd\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.replaceText('= Hello\n\nWelcome.\nCome in.\n\nEnd\n')
  const counts = { name: '4 added, 3 removed' }
  const drawn = async () => {
    await expect(page.locator('.cm-line.cm-diff-added')).toHaveCount(4)
    await expect(page.locator('.cm-line.cm-diff-removed')).toHaveCount(3)
  }

  const file = (await alice.openChanges()).getByRole('row', { name: 'main.typ', exact: true })
  await expect(file.getByRole('img', counts)).toBeVisible()
  await file.click()
  await drawn()
  await expect(page.locator('.cm-editor').getByRole('img', counts)).toBeVisible()

  await alice.commit('Welcome people')
  await openList(page)
  await version(page, 'Welcome people').click()
  await expect(page.getByRole('group', { name: 'Commit', exact: true }).getByRole('img', counts)).toBeVisible()
  await look(page, 'Welcome people')
  await drawn()
  // Of the commit, and of its file.
  await expect(shown(page).getByRole('img', counts)).toHaveCount(2)
})

test("a commit's files are one text that can only be read", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Change both')
  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change both')

  const text = shown(page).getByRole('textbox', { name: 'Change both' })
  await expect(text).toContainText('Doors open at 7.')
  await expect(text).toContainText('Sixteen rooms.')
  const before = await text.locator('.cm-line').allTextContents()
  await text.getByText('Doors open at 7.').click()
  await page.keyboard.type('x')
  await expect(page.getByText("Commits can't be edited")).toBeVisible()
  for (const key of ['Enter', 'Backspace', 'Delete', 'Alt+ArrowUp', 'ControlOrMeta+z']) await page.keyboard.press(key)
  expect(await text.locator('.cm-line').allTextContents()).toEqual(before)

  // One selection goes through both files.
  await page.keyboard.press('ControlOrMeta+a')
  expect(await page.evaluate(() => getSelection()!.toString())).toMatch(/Sixteen rooms[^]*Doors open at 7/)
  expect(await alice.savedText('main.typ')).toBe('= Handbook\n\nDoors open at 7.\n')
})

test('commits are found by their words, person, files and id', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= Handbook\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Edit both')
  await bob.replace('main.typ', '= The handbook\n')
  await bob.commit('Retitle')
  await pushAndSync(server, alice, { 'notes.typ': 'From outside.\n' })

  const { page } = alice
  const rows = versions(page).getByRole('row')
  await openHistory(alice)
  await expect(rows).toHaveCount(5)
  await find(page).fill('chapters/')
  await expect(rows).toHaveCount(2)
  await find(page).fill('main bob')
  await expect(rows).toHaveCount(1)
  await expect(version(page, 'Retitle')).toBeVisible()
  await find(page).fill('nothing like this')
  await expect(page.getByText('Nothing matches')).toBeVisible()

  await find(page).fill('retitle')
  await expect(rows).toHaveCount(1)
  await find(page).press('Enter')
  await expect(shown(page)).toHaveAccessibleName('Retitle')
  const id = new URL(page.url()).searchParams.get('commit')!
  await page.getByRole('button', { name: /, history$/ }).click()
  await find(page).fill(id.slice(0, 7))
  await expect(rows).toHaveCount(1)
  await expect(version(page, 'Retitle')).toBeVisible()
  await find(page).press('Escape')
  await expect(versions(page)).toBeHidden()
})

test("a commit opened from a file's history also counts the lines of the files it leaves closed", async ({ startSession }) => {
  const large = (row: string) => `${row}\n`.repeat(70_000)
  const [alice] = await startSession({ ...FILES, 'gone.csv': large('Twelve, thirteen.'), 'kept.csv': large('Only moved, not edited.') }, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\nBring your ID.\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.replace('data.bin', 'a\0\nb\0\n')
  await alice.replace('logo.png', 'Not read')
  await alice.replace('new.csv', large('A row of numbers.'))
  await alice.remove('gone.csv')
  await alice.rename('kept.csv', 'moved.csv')
  await alice.commitIfChanged('Edit both')

  const { page } = alice
  const read: string[] = []
  page.on('request', (request) => void read.push(...(request.url().match(/(?<=\/history\/\w+\/files\/).+/) ?? [])))
  await page.goto(alice.session.workspacePage)
  await alice.chooseForFile('main.typ', 'File history')
  await versions(page).waitFor()
  await look(page, 'Edit both')
  await expect(shown(page).getByRole('button', { name: 'chapters/rooms.typ', exact: true })).toHaveAttribute('aria-expanded', 'false')
  for (const name of ['3 added, 2 removed', '2 added, 1 removed', '1 added, 1 removed']) {
    await expect(shown(page).getByRole('img', { name })).toBeVisible()
  }
  await expect(shown(page).locator('.cm-diff-row').filter({ hasText: 'data.bin' })).toContainText('Added')
  // Large files and images are only read once they are opened.
  expect([...new Set(read)].sort()).toEqual(['chapters/rooms.typ', 'data.bin', 'main.typ'])
  await expect(shown(page).getByRole('button', { name: 'Revert new.csv' })).toHaveCount(1)
  await expect(shown(page).getByRole('button', { name: 'Revert moved.csv' })).toHaveCount(0)
  await shown(page).getByRole('button', { name: 'gone.csv', exact: true }).click()
  await expect(shown(page).getByRole('img', { name: '0 added, 70000 removed' })).toBeVisible()
})

test('text that a restore replaced is in the history', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")
  await alice.discard('main.typ')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Saved copy of main.typ')
  await expect(shown(page)).toContainText('Before Alice replaced it')
  // That would open the file as it is now.
  await expect(shown(page).getByRole('link', { name: /^Open file/ })).toHaveCount(0)
  await expect(shown(page)).toContainText("Bob's draft.")
  // It is no version of the workspace, which stays as it is now.
  await expect(page.getByRole('link', { name: 'Open current file' })).toHaveCount(0)
  await expect(alice.fileRow('main.typ')).toBeVisible()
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
  await find(page).fill('chapters/')
  await expect(version(page, 'Change chapters/rooms.typ')).toBeVisible()
  await find(page).fill('')
  await page.keyboard.press('Escape')

  await alice.open('final.typ')
  await page.getByRole('button', { name: 'File history' }).click()
  await expect(versions(page).getByRole('row')).toHaveCount(2)
  await version(page, 'Change').click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(shown(page)).toContainText('Bring a pencil.')
})

test('the uncommitted edits are above the commits and open the changes', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await openList(page)
  await expect(versions(page).getByRole('row').first()).toHaveAccessibleName('No changes')
  await page.keyboard.press('Escape')

  await alice.replace('main.typ', '= Handbook\n')
  await openList(page)
  await expect(versions(page).getByRole('row').first()).toContainText('Uncommitted changes1 file')
  await find(page).fill('change')
  await expect(working(page)).toBeHidden()
  await find(page).fill('')
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await openList(page)
  await working(page).click()
  await expect(page.getByRole('group', { name: 'Changes', exact: true })).toBeVisible()
  // Like any other row, it only shows its files: the commit stays open.
  await expect(page.getByRole('button', { name: /, history$/, includeHidden: true })).toHaveText(/^[0-9a-f]{7}1 uncommitted change$/)

  await page.keyboard.press('Escape')
  await alice.open('chapters/rooms.typ')
  await page.getByRole('button', { name: 'File history' }).click()
  await versions(page).waitFor()
  await expect(working(page)).toBeHidden()
})

test('other branches are in the graph, to look at', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page, session } = alice
  server.pushBranch(session.repo, 'new-rooms', { 'chapters/rooms.typ': 'Forty rooms.\n' })
  server.push(session.repo, { 'main.typ': '= Guide\n' })

  await openHistory(alice)
  await expect(async () => {
    await page.reload()
    await openList(page)
    await expect(version(page, 'Change chapters/rooms.typ')).toContainText('new-rooms', { timeout: 1000 })
    await expect(versions(page).getByRole('row', { name: 'Change main.typ', exact: true })).toContainText('main', { timeout: 1000 })
  }).toPass()

  await look(page, 'Change chapters/rooms.typ')
  await expect(shown(page)).toContainText('Forty rooms.')
  await expect(shown(page).getByRole('button', { name: /Restore|Revert|Undo|More actions for/ })).toHaveCount(0)
})

test("a file moved out of a folder is among the folder's uncommitted edits", async ({ startSession }) => {
  const [alice] = await startSession({ ...FILES, 'chapters/teams.typ': 'Eighty teams.\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.rename('chapters/rooms.typ', 'rooms.typ')
  await expect(page.getByRole('row', { name: 'rooms.typ', exact: true })).toBeVisible()
  await page.getByRole('row', { name: 'chapters', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Folder history' }).click()
  await expect(working(page)).toBeVisible()
})

test("the uncommitted edits aren't named like a commit, whatever their message will be", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.replace('main.typ', '= Handbook\n')
  const changes = await alice.openChanges()
  await changes.getByLabel('What changed').fill('Keep only the title')
  await expect(versions(page).getByRole('row').first()).toHaveText('Uncommitted changes1 file')
})

test('a link to an old saved copy opens it', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")
  await alice.discard('main.typ')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Saved copy of main.typ')
  await expect(shown(page)).toContainText("Bob's draft.")
  // Commits are timed by the second, and these have to come after it.
  await page.waitForTimeout(1100)
  await pushAndSync(server, alice, ...numbered(51))
  await page.reload()
  await openList(page)
  await expect(version(page, 'Change 51.typ')).toBeVisible()
  await expect(version(page, 'Saved copy of main.typ')).toHaveCount(0)
  await expect(shown(page)).toContainText("Bob's draft.")
})

test("a commit's header has its whole message, and who, when and how much below it", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  const message = `Say when the doors open, ${'and where to wait, '.repeat(12)}and who to ask`
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\nAsk Bob.\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  const body = 'Bob asked for this.\n\nThe rooms:\n- North\n- South'
  await alice.commit(`${message}\n\n${body}`)
  await openList(page)
  await version(page, message).click()
  await page.getByRole('link', { name: 'Open changes' }).click()

  const header = page.getByRole('article', { name: message }).locator('header').first()
  const title = header.getByRole('heading', { name: message })
  expect(await title.evaluate((dom) => dom.scrollWidth <= dom.clientWidth && dom.scrollHeight <= dom.clientHeight)).toBe(true)
  expect(await header.getByRole('paragraph').innerText()).toBe(body)
  const about = header.locator('> div').last()
  await expect(about).toHaveText(/Alice, Today at \d+:\d\d [AP]M[0-9a-f]{7}2 changed files\+3−2$/)
  const [top, below, more] = await Promise.all([title, about, header.getByRole('button', { name: 'More actions' })].map(async (part) => (await part.boundingBox())!))
  expect(top.height).toBeGreaterThan(40)
  expect(below.y).toBeGreaterThanOrEqual(top.y + top.height)
  expect(more.y).toBeLessThan(top.y + 20)
})

test('the files of the picked row are beside the history', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.replace('main.typ', '= A title long enough to leave no room for the time\n')
  await alice.commit('Give the handbook a title that is much too long to fit on its line of the history beside the time')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.open('main.typ')
  const changes = await alice.openChanges()
  await expect(changes.getByLabel('What changed')).toBeFocused()
  await changes.getByLabel('What changed').fill('Add a room')

  // The rows end in line, however long their titles are.
  const list = (await versions(page).boundingBox())!
  for (const time of await versions(page).getByTitle(/, Today at /).all()) {
    const { x, width } = (await time.boundingBox())!
    expect(x + width).toBeLessThan(list.x + list.width)
  }

  // The lines under what tops the two sides meet.
  const bottomOf = async (header: Locator) => header.evaluate((dom) => dom.getBoundingClientRect().bottom)
  const search = find(page).locator('xpath=ancestor::*[@data-rac][1]')
  expect(await bottomOf(changes.getByText('Files to commit').locator('xpath=../..'))).toBe(await bottomOf(search))
  const [all, one] = await Promise.all(['All files', 'chapters/rooms.typ'].map((name) => changes.getByRole('checkbox', { name, exact: true }).locator('xpath=ancestor::label').evaluate((dom) => dom.getBoundingClientRect().right)))
  expect(one).toBe(all)

  const commit = page.getByRole('group', { name: 'Commit', exact: true })
  await version(page, 'Give the handbook').click()
  await expect(changes).toBeHidden()
  await expect(commit.getByRole('row', { name: 'main.typ' })).toBeVisible()
  await working(page).click()
  await expect(changes.getByLabel('What changed')).toHaveValue('Add a room')

  // Searching hides the uncommitted row. Clearing the search leaves the focus where it was.
  await find(page).fill('handbook')
  await expect(commit.getByRole('row', { name: 'main.typ' })).toBeVisible()
  await find(page).fill('')
  await expect(changes).toBeVisible()
  await expect(find(page)).toBeFocused()

  // With little room, one side shows at a time.
  await page.setViewportSize({ width: 700, height: 800 })
  await expect(versions(page)).toBeHidden()
  await changes.getByRole('button', { name: 'History', exact: true }).click()
  await expect(changes).toBeHidden()
  await version(page, 'Give the handbook').click()
  await commit.getByRole('row', { name: 'main.typ' }).click()
  await expect(shown(page)).toHaveAccessibleName(/^Give the handbook/)
  await expect(page.getByRole('dialog', { name: 'History' })).toBeHidden()
})

test("a file's history says which file it is of, and Backspace shows every commit", async ({ startSession, server }) => {
  const deep = 'handbook/for-the-volunteers/at-the-spring-tournament/in-the-north-building/chapters/rooms.typ'
  const [alice] = await startSession({ ...FILES, [deep]: 'Two rooms.\n' }, 'Alice')
  await pushAndSync(server, alice, { 'main.typ': '= Guide\n' })
  const { page } = alice
  const openFor = async (path: string) => {
    await alice.open(path)
    await page.getByRole('button', { name: 'File history' }).click()
    await expect(versions(page).getByRole('row')).toHaveCount(1)
  }
  await openFor('chapters/rooms.typ')
  const filter = page.getByRole('dialog', { name: 'History' }).getByTitle('chapters/rooms.typ', { exact: true })
  await expect(filter).toHaveText('@chapters/rooms.typ')
  await expect(find(page)).toHaveAttribute('placeholder', 'Add words or @')

  // Emptying the box is not enough to leave the file.
  await find(page).fill('ab')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await expect(find(page)).toHaveValue('')
  await expect(filter).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(filter).toBeHidden()
  await expect(version(page, 'Change main.typ')).toHaveCount(2)
  await expect(find(page)).toBeFocused()
  await expect(find(page)).toHaveAttribute('placeholder', 'Find by words, or @ a file or person')
  await page.keyboard.press('Escape')

  // A long path keeps the file's whole name, and room to type.
  await openFor(deep)
  const name = page.getByRole('dialog', { name: 'History' }).getByTitle(deep, { exact: true }).getByText('rooms.typ', { exact: true })
  // Its text measured on its own, as widths of elements are rounded.
  const cut = await name.evaluate((dom) => {
    const text = document.createRange()
    text.selectNodeContents(dom)
    return text.getBoundingClientRect().width - dom.getBoundingClientRect().width
  })
  expect(cut).toBeLessThanOrEqual(0.01)
  expect((await find(page).boundingBox())!.width).toBeGreaterThan(120)
  await page.getByRole('button', { name: `Remove @${deep}` }).click()
  await expect(find(page)).toBeFocused()
})

test('@ in the search box picks files and people to list the commits of', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'handbook/rooms.typ': 'Two rooms.\n' }, 'Alice', 'Bob')
  await alice.replace('main.typ', '= Welcome\n')
  await alice.commit('Welcome everyone')
  await bob.replace('chapters/rooms.typ', 'Ten rooms.\n')
  await bob.commit('Count the rooms')
  await bob.replace('main.typ', '= Good morning\n')
  await bob.commit('Say good morning')
  const { page } = alice
  await openList(page)
  const list = page.getByRole('listbox', { name: 'Files and people' })
  const mine = version(page, 'Welcome everyone')
  const rooms = version(page, 'Count the rooms')
  const morning = version(page, 'Say good morning')

  // The list narrows, and two files with one name can be told apart.
  await find(page).pressSequentially('@')
  await expect(list.getByRole('option', { name: 'Bob' })).toBeVisible()
  await expect(list.getByRole('option', { name: 'main.typ' })).toBeVisible()
  await find(page).pressSequentially('rooms')
  await expect(list.getByRole('option')).toHaveText(['rooms.typhandbook', 'rooms.typchapters'])
  await expect(morning).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(list).toBeHidden()
  await expect(find(page)).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Remove @chapters/rooms.typ' })).toBeVisible()
  await expect(rooms).toBeVisible()
  await expect(morning).toHaveCount(0)

  // Another file adds to it, a person and words narrow it.
  await find(page).pressSequentially('@main')
  await list.getByRole('option', { name: 'main.typ' }).click()
  await expect(find(page)).toBeFocused()
  await expect(mine).toBeVisible()
  await expect(rooms).toBeVisible()
  await find(page).pressSequentially('@bo')
  await page.keyboard.press('Tab')
  await expect(mine).toHaveCount(0)
  await expect(rooms).toBeVisible()
  await expect(morning).toBeVisible()
  await find(page).pressSequentially('morning')
  await expect(rooms).toHaveCount(0)
  await expect(morning).toBeVisible()

  // Escape closes the list first, then the history.
  await find(page).fill('')
  await find(page).pressSequentially('@al')
  await expect(list.getByRole('option', { name: 'Alice' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(find(page)).toHaveValue('@al')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'History' })).toBeHidden()
})

test('an @ that nothing is called finds commits with it in their message', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Welcome\n')
  await alice.commit('Use @preview/cetz for the map')
  await alice.replace('main.typ', '= Good morning\n')
  await alice.commit('Say good morning')
  const { page } = alice
  await openList(page)
  await find(page).pressSequentially('@preview/cetz')
  await expect(page.getByRole('listbox', { name: 'Files and people' })).toBeHidden()
  await expect(version(page, 'Say good morning')).toHaveCount(0)
  await expect(version(page, 'Use @preview/cetz for the map')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(shown(page)).toHaveAccessibleName('Use @preview/cetz for the map')
})

/** Keeps the answers to requests from arriving until the returned function is called. */
async function holdBack(page: Page, url: RegExp) {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route(url, async (route) => {
    await released
    await route.continue()
  })
  return release
}

test('Enter pressed before the search is done opens what it finds', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Welcome\n')
  await alice.commit('Welcome everyone')
  await alice.replace('main.typ', '= Good morning\n')
  await alice.commit('Say good morning')
  const { page } = alice
  await openList(page)
  const release = await holdBack(page, /\/log\?.*q=/)
  await find(page).pressSequentially('welcome')
  await page.keyboard.press('Enter')
  // Typing on asks for something else, so that Enter is over.
  await page.keyboard.type(' every')
  release()
  await expect(version(page, 'Say good morning')).toHaveCount(0)
  await expect(version(page, 'Welcome everyone')).toBeVisible()
  await expect(shown(page)).toHaveCount(0)

  await find(page).fill('')
  await expect(version(page, 'Say good morning')).toBeVisible()
  const releaseNext = await holdBack(page, /\/log\?.*q=/)
  await find(page).pressSequentially('everyone')
  await page.keyboard.press('Enter')
  await expect(version(page, 'Say good morning')).toBeVisible()
  releaseNext()
  await expect(shown(page)).toHaveAccessibleName('Welcome everyone')
})

test('Enter pressed before the files and people to pick from are there picks the first match', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', '= Welcome\n')
  await bob.commit('Welcome everyone')
  await alice.replace('main.typ', '= Good morning\n')
  await alice.commit('Use @preview/cetz')
  const { page } = alice
  await openList(page)
  const release = await holdBack(page, /\/log\/(paths|people)$/)
  await find(page).pressSequentially('@bob')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('listbox', { name: 'Files and people' })).toHaveText('Loading…')
  release()
  await expect(page.getByRole('button', { name: 'Remove @Bob' })).toBeVisible()
  await expect(find(page)).toHaveValue('')
  await expect(version(page, 'Use @preview/cetz')).toHaveCount(0)
  await expect(version(page, 'Welcome everyone')).toBeVisible()
})

test('the last file to pick with @ can be clicked in a short window', async ({ startSession }) => {
  const names = Array.from({ length: 20 }, (_, i) => `file${i + 10}.typ`)
  const [alice] = await startSession(Object.fromEntries(names.map((name) => [name, name])), 'Alice')
  const { page } = alice
  await page.setViewportSize({ width: 1100, height: 270 })
  await openHistory(alice)
  await find(page).pressSequentially('@file')
  const options = page.getByRole('listbox', { name: 'Files and people' }).getByRole('option')
  await expect(options).toHaveCount(20)
  const name = await options.last().getAttribute('aria-label')
  await options.last().click()
  await expect(page.getByRole('button', { name: `Remove @${name}` })).toBeVisible()
})

test("a file of a commit opened in a new browser tab is the one that's shown", async ({ startSession }) => {
  const long = (name: string) => Array.from({ length: 80 }, (_, i) => `${name} ${i + 1}`).join('\n')
  const [alice] = await startSession({ 'a.typ': long('first'), 'b.typ': long('second') }, 'Alice')
  const { page } = alice
  await openHistory(alice)
  await version(page, 'Change a.typ, b.typ').click()
  const href = await page.getByRole('group', { name: 'Commit', exact: true }).getByRole('row', { name: 'b.typ' }).getByRole('link').getAttribute('href')
  await page.goto(href!)
  await expect(shown(page).getByText('second 1', { exact: true })).toBeInViewport()
  await expect(shown(page).getByText('first 1', { exact: true })).toHaveCount(0)
})

test("a commit opens at the file it matched, not at another one with that file's old name", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'The plan.\nLine two.\nLine three.\n', 'b.typ': 'Bees\n' }, 'Alice')
  const { page } = alice
  await alice.rename('a.typ', 'final.typ')
  await alice.commit('Rename the plan')
  await alice.replace('a.typ', 'A different text\n')
  await alice.replace('b.typ', 'More bees\n')
  await alice.commit('Add another file')
  await openHistory(alice)
  await find(page).pressSequentially('@final')
  await expect(page.getByRole('option', { name: 'final.typ', exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await find(page).pressSequentially('@b.typ')
  await expect(page.getByRole('option', { name: 'b.typ', exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(version(page, 'Rename the plan')).toBeVisible()
  await version(page, 'Add another file').click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(shown(page).getByText('More bees')).toBeVisible()
  await expect(shown(page).getByText('A different text')).toHaveCount(0)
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
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(shown(page)).toContainText('Fifteen rooms.')
})

test('a file is restored from the history, and what it replaced is kept', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= New\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await expect(shown(page).getByRole('button', { name: 'Revert main.typ' })).toBeEnabled()

  // Someone edits the file while this version is being looked at.
  await bob.replace('main.typ', "Bob's draft.\n")
  await restoreFile(page, 'main.typ')
  const warning = page.getByRole('alertdialog', { name: 'Replace newer edits?' })
  await expect(warning).toContainText('main.typ changed since you opened this version, with edits by Bob')
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await expect(warning).toBeHidden()
  expect(await alice.savedText('main.typ')).toBe("Bob's draft.\n")

  await restoreFile(page, 'main.typ')
  await warning.getByRole('button', { name: 'Restore file' }).click()
  await expect(page.getByText('Restored main.typ')).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe(FILES['main.typ'])
  expect(await alice.savedText('chapters/rooms.typ')).toBe('Sixteen rooms.\n')

  // Bob's text is in the list, and can be put back the same way.
  await look(page, 'Saved copy of main.typ')
  await expect(shown(page)).toContainText("Bob's draft.")
  await shown(page).getByRole('button', { name: 'Restore file' }).click()
  await confirmRestore(page)
  await expect.poll(() => alice.savedText('main.typ')).toBe("Bob's draft.\n")
})

test('one change of a commit, or all it did to a file, is undone and later edits stay', async ({ startSession }) => {
  const rules = (first: string, food: string, last: string) => `= Rules\n\n${first}\n\nBring a pencil.\n\n${food}${last}\n`
  const [alice, bob] = await startSession({ 'main.typ': rules('No phones.', 'No food.\n\n', 'Be on time.') }, 'Alice', 'Bob')
  await alice.replace('main.typ', rules('No phones or watches.', '', 'Be on time.'))
  await alice.commit('Shorten the rules')
  await bob.replace('main.typ', rules('No phones or watches.', '', 'Be early.'))

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Shorten the rules')
  const changes = shown(page).getByRole('button', { name: 'Undo this change' })
  await expect(changes).toHaveCount(2)
  await changes.last().click()
  await expect.poll(() => alice.savedText('main.typ')).toBe(rules('No phones or watches.', 'No food.\n\n', 'Be early.'))
  await expect(page.getByText('Undid the change to main.typ')).toBeVisible()

  await shown(page).getByRole('button', { name: 'Revert main.typ' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toBe(rules('No phones.', 'No food.\n\n', 'Be early.'))

  await expect(page.getByText('Commit to add it to main.').last()).toBeVisible()
  await page.getByRole('button', { name: 'Open Changes' }).last().click()
  await expect(page.getByRole('group', { name: 'Changes', exact: true })).toContainText('main.typ')
  await page.keyboard.press('Escape')
  await look(page, 'Shorten the rules')
})

const guide = (phones: string, food: string, last: string) => `= Rules\n\n${phones}\n\nBring a pencil.\n\n${food}\n\n${last}\n`
const conflict = (mine: string, theirs: string) => `<<<<<<< This session\n${mine}\n=======\n${theirs}\n>>>>>>> Before “Tighten the rules”`
const GUIDE = { 'main.typ': guide('No phones.', 'No food.', 'Be on time.') }
const STRICTER = guide('No phones or watches.', 'No food or drinks.', 'Be on time.')

test('a revert that partly clashes takes back the rest, and leaves a conflict in the text', async ({ startSession, server }, info) => {
  const [alice, bob] = await startSession(GUIDE, 'Alice', 'Bob')
  await alice.replace('main.typ', STRICTER)
  await alice.commit('Tighten the rules')
  await bob.replace('main.typ', guide('No phones at all.', 'No food or drinks.', 'Be early.'))

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Tighten the rules')
  await shown(page).getByRole('button', { name: 'Revert main.typ' }).click()
  await expect(page.getByText('main.typ has a conflict to fix')).toBeVisible()
  await expect.poll(() => alice.savedText('main.typ')).toBe(guide(conflict('No phones at all.', 'No phones.'), 'No food.', 'Be early.'))

  await page.getByRole('button', { name: 'Open it' }).click()
  const mine = page.getByRole('group', { name: 'Conflict, this session' })
  const other = page.getByRole('group', { name: 'Conflict, other version' })
  await expect(mine.getByRole('button', { name: 'Keep both' })).toBeVisible()
  await expect(page.getByText('main.typ has a conflict. Choose a version in the text, or edit it and take the markers out.')).toBeVisible()
  // The preview has this session's side, and no error.
  await expect(page.getByText(/error/i)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('revert-conflict.png') })

  // The colleague has it too, and settles it for both.
  await bob.open('main.typ')
  await bob.page.getByRole('group', { name: 'Conflict, other version' }).getByRole('button', { name: 'Use this' }).click()
  await expect(other).toHaveCount(0)
  const settled = guide('No phones.', 'No food.', 'Be early.')
  await expect.poll(() => alice.savedText('main.typ')).toBe(settled)
  await alice.commit('Loosen the rules')
  expect(server.read(alice.session.repo, 'main.typ')).toBe(settled)
})

test('a conflict with a broken marker lasts until it is marked as resolved', async ({ startSession }) => {
  const [alice] = await startSession(GUIDE, 'Alice')
  await alice.replace('main.typ', STRICTER)
  await alice.commit('Tighten the rules')
  await alice.replace('main.typ', guide('No phones at all.', 'No food or drinks.', 'Be on time.'))

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Tighten the rules')
  await shown(page).getByRole('button', { name: 'Revert main.typ' }).click()
  await page.getByRole('button', { name: 'Open it' }).click()
  const broken = guide(conflict('No phones at all.', 'No phones.').replace('<<<<<<< This', '<<< This'), 'No food.', 'Be on time.')
  await alice.replace('main.typ', broken)
  await expect(page.getByRole('group', { name: 'Conflict, this session' })).toHaveCount(0)
  await expect.poll(() => alice.savedText('main.typ')).toBe(broken)
  await expect(page.getByText('main.typ has a conflict.')).toBeVisible()
  // The uncommitted changes have the same button.
  await page.goto(`${alice.session.workspacePage}?changes`)
  await page.getByRole('button', { name: 'Mark as resolved' }).click()
  await expect(page.getByText('main.typ has a conflict.')).toHaveCount(0)
  expect(await alice.savedText('main.typ')).toBe(broken)
})

test('a revert of an added file that was edited since asks which version to keep', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Text' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.replace('new.typ', 'New.')
  await alice.commit('Add a file')
  await alice.replace('new.typ', 'New, edited.')
  await openHistory(alice)
  await look(page, 'Add a file')
  await shown(page).getByRole('button', { name: 'Revert new.typ' }).click()
  await page.getByRole('button', { name: 'Open it' }).click()
  await expect(page.getByRole('button', { name: "Keep this session's" })).toBeVisible()
  await page.getByRole('button', { name: 'Delete it' }).click()
  await expect.poll(() => alice.savedText('new.typ')).toBeNull()
  await expect(page.getByText('new.typ has a conflict')).toHaveCount(0)
})

test('a revert of a file that was deleted since asks for a version of it from the history', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Text', 'gone.typ': 'Old.' }, 'Alice')
  const { page } = alice
  await alice.replace('gone.typ', 'New.')
  await alice.commit('Edit a file')
  await alice.remove('gone.typ')
  await openHistory(alice)
  await look(page, 'Edit a file')
  await shown(page).getByRole('button', { name: 'Revert gone.typ' }).click()
  await page.getByRole('button', { name: 'Open it' }).click()
  await page.getByRole('button', { name: 'Keep it deleted' }).click()
  await expect(page.getByText('gone.typ has a conflict')).toHaveCount(0)
})

test('Revert works when the page scrolls while it is pressed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Old.' }, 'Alice')
  const { page } = alice
  await alice.replace('main.typ', 'New.')
  await alice.commit('Edit a file')
  await openHistory(alice)
  await look(page, 'Edit a file')
  const revert = shown(page).getByRole('button', { name: 'Revert main.typ' })
  await expect(revert).toBeEnabled()
  const scroller = shown(page).locator('.cm-scroller')
  await revert.hover()
  await page.mouse.down()
  await page.mouse.wheel(0, 7)
  await expect.poll(() => scroller.evaluate(({ scrollTop }) => scrollTop)).toBe(7)
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  await page.mouse.up()
  await expect.poll(() => alice.savedText('main.typ')).toBe('Old.')
})

test('undoing a choice in the editor makes it a conflict again', async ({ startSession }) => {
  const [alice] = await startSession(GUIDE, 'Alice')
  await alice.replace('main.typ', STRICTER)
  await alice.commit('Tighten the rules')
  await alice.replace('main.typ', guide('No phones at all.', 'No food or drinks.', 'Be on time.'))
  const { page } = alice
  await openHistory(alice)
  await look(page, 'Tighten the rules')
  await shown(page).getByRole('button', { name: 'Revert main.typ' }).click()
  await page.getByRole('button', { name: 'Open it' }).click()
  await page.getByRole('group', { name: 'Conflict, this session' }).getByRole('button', { name: 'Use this' }).click()
  await expect(page.getByText('main.typ has a conflict.')).toHaveCount(0)
  await expect.poll(() => alice.savedText('main.typ')).not.toContain('<<<<')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByText('main.typ has a conflict.')).toBeVisible()
  await expect(page.getByRole('group', { name: 'Conflict, this session' })).toBeVisible()
})

test('a revert that clashes everywhere can be settled with either button or by typing', async ({ startSession }) => {
  const [alice] = await startSession(GUIDE, 'Alice')
  await alice.replace('main.typ', STRICTER)
  await alice.commit('Tighten the rules')
  await alice.replace('main.typ', guide('No phones at all.', 'No food at all.', 'Be on time.'))
  await alice.commit('Forbid them')

  const { page } = alice
  await alice.chooseFromMore('Stop editing')
  await openHistory(alice)
  await look(page, 'Tighten the rules')
  await shown(page).getByRole('button', { name: 'Revert main.typ' }).click()
  // Opening it starts editing.
  await page.getByRole('button', { name: 'Open it' }).click()
  const mine = page.getByRole('group', { name: 'Conflict, this session' })
  await expect(mine).toHaveCount(2)

  // It can't be committed, and the list of changes leads to it.
  const panel = await alice.openChanges()
  await expect(panel).toContainText('main.typ has a conflict.')
  await expect(panel.getByRole('button', { name: /^Commit/ })).toHaveCount(0)
  await panel.getByRole('button', { name: 'Resolve conflict' }).click()

  await expect(mine).toHaveCount(2)
  await mine.first().getByRole('button', { name: 'Keep both' }).click()
  await expect(mine).toHaveCount(1)
  await expect.poll(() => alice.savedText('main.typ')).toBe(guide('No phones at all.\nNo phones.', conflict('No food at all.', 'No food.'), 'Be on time.'))
  await alice.replace('main.typ', guide('No phones.', 'Bring your own food.', 'Be on time.'))
  await expect(mine).toHaveCount(0)
  await expect(page.getByText('main.typ has a conflict.')).toHaveCount(0)
  await alice.commit('Allow food')
})

test('a deleted file is restored from the commit that deleted it', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.remove('chapters/rooms.typ')
  await alice.commit('Drop the rooms')
  const { page } = alice
  await openHistory(alice)
  await look(page, 'Drop the rooms')
  await shown(page).getByRole('button', { name: 'Restore file chapters/rooms.typ' }).click()
  await expect(page.getByText('Undid the change to rooms.typ')).toBeVisible()
  expect(await alice.savedText('chapters/rooms.typ')).toBe('Fifteen rooms.\n')
})

test('a restore reaches a colleague who has the file open, and their text can be put back', async ({ startSession, server }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Alpha\nBravo\nCharlie' }, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.typeAtEndOf(2, ' newest')
  await expectText([bob], 'main.typ', 'Alpha\nBravo newest\nCharlie')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ')
  await restoreFile(page, 'main.typ')
  await expectText([bob], 'main.typ', 'Alpha\nBravo\nCharlie')
  await look(page, 'Saved copy of main.typ')
  await shown(page).getByRole('button', { name: 'Restore file' }).click()
  await confirmRestore(page)
  await expectText([bob], 'main.typ', 'Alpha\nBravo newest\nCharlie')

  await bob.typeAtEndOf(3, ' after')
  await expectText([bob], 'main.typ', 'Alpha\nBravo newest\nCharlie after')
  await bob.commit('Edit')
  expect(server.read(bob.session.repo, 'main.typ')).toBe('Alpha\nBravo newest\nCharlie after')
})

test('text typed offline is added to a version restored meanwhile', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Alpha\nBravo\nCharlie' }, 'Alice', 'Bob')
  await alice.replace('main.typ', 'Alpha changed\nBravo\nCharlie')
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(3, ' offline')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ')
  await restoreFile(page, 'main.typ')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha\nBravo\nCharlie')
  await bob.goOnline()
  await expectText([bob], 'main.typ', 'Alpha\nBravo\nCharlie offline')
})

test('a version from before a rename goes into the file under its new name', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'draft.typ': 'Bring a pencil.\nBring an eraser.\n' }, 'Alice')
  await alice.rename('draft.typ', 'final.typ')
  await alice.commit('Rename the draft')
  await alice.replace('final.typ', 'Bring a pen.\nBring an eraser.\n')
  await alice.commit('Allow pens')

  const { page } = alice
  await alice.open('final.typ')
  await page.getByRole('button', { name: 'File history' }).click()
  await versions(page).waitFor()
  await look(page, 'Change draft.typ')
  await expect(shown(page)).toContainText('Bring a pencil.')
  await restoreFile(page, 'draft.typ')
  await expect(page.getByText('Restored final.typ')).toBeVisible()
  await alice.commit('Back to pencils')
  expect(server.list(alice.session.repo)).toEqual(['final.typ'])
  expect(server.read(alice.session.repo, 'final.typ')).toBe('Bring a pencil.\nBring an eraser.\n')
})

test('a version from before a rename leaves alone a new file with the old name', async ({ startSession }) => {
  const [alice] = await startSession({ 'draft.typ': 'Bring a pencil.\nBring an eraser.\n' }, 'Alice')
  const { page, session } = alice
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await alice.rename('draft.typ', 'final.typ')
  await alice.commit('Rename the draft')
  await alice.replace('final.typ', 'Bring a pen.\nBring an eraser.\n')
  await alice.replace('draft.typ', 'Something else.\n')
  await alice.commit('Start another draft')

  await page.goto(`${session.page('draft.typ')}?commit=${entries[0].id}`)
  await expect(alice.content).toContainText('Bring a pencil.')
  await page.getByRole('button', { name: 'Restore file' }).click()
  await confirmRestore(page)
  await expect(page.getByText('Restored final.typ')).toBeVisible()
  await expect.poll(() => alice.savedText('final.typ')).toBe('Bring a pencil.\nBring an eraser.\n')
  expect(await alice.savedText('draft.typ')).toBe('Something else.\n')
})

test('a saved copy goes back into the file it is of, not one that had its name before', async ({ startSession }) => {
  const [alice] = await startSession({ 'draft.typ': 'Bring a pencil.\nBring an eraser.\n' }, 'Alice')
  await alice.rename('draft.typ', 'final.typ')
  await alice.commit('Rename the draft')
  await alice.replace('draft.typ', 'Another draft.\n')
  await alice.discard('draft.typ')
  await alice.replace('draft.typ', 'A third draft.\n')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Saved copy of draft.typ')
  await shown(page).getByRole('button', { name: 'Restore file' }).click()
  await confirmRestore(page)
  await expect(page.getByText('Restored draft.typ')).toBeVisible()
  await expect.poll(() => alice.savedText('draft.typ')).toBe('Another draft.\n')
  expect(await alice.savedText('final.typ')).toBe('Bring a pencil.\nBring an eraser.\n')
})

test('a file that became a folder can be restored', async ({ startSession, server }) => {
  const [alice] = await startSession({ notes: 'A file.\n' }, 'Alice')
  await alice.remove('notes')
  await alice.replace('notes/a.typ', 'In a folder.\n')
  await alice.commit('Split the notes')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change notes')
  await restoreFile(page, 'notes')
  await expect(page.getByText('Restored notes')).toBeVisible()
  await openList(page)
  await expect(version(page, 'Saved copy of notes/a.typ')).toBeVisible()
  await page.keyboard.press('Escape')
  await alice.commit('One file again')
  expect(server.list(alice.session.repo)).toEqual(['notes'])
  expect(server.read(alice.session.repo, 'notes')).toBe('A file.\n')
})

test('a file open at an older version is restored from there', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.commit('Open the doors earlier')
  const { page } = alice
  await openHistory(alice)
  await openAt(alice, 'Change main.typ, chapters/rooms.typ', 'main.typ')
  await expect(alice.content).toContainText('Doors open at 8.')
  await page.getByRole('button', { name: 'Restore file' }).click()
  await confirmRestore(page)
  await expect(page.getByText('Restored main.typ')).toBeVisible()
  await expect.poll(() => alice.savedText('main.typ')).toBe(FILES['main.typ'])
  await page.getByRole('link', { name: 'Open current file' }).click()
  await expect(alice.content).toContainText('Doors open at 8.')

  server.setOthersRole(alice.session.workspace, 'view')
  await openHistory(bob)
  await openAt(bob, 'Open the doors earlier', 'main.typ')
  await expect(bob.content).toContainText('Doors open at 7.')
  await expect(bob.page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await expect(bob.page.getByRole('button', { name: 'Restore file' })).toHaveCount(0)
})

test('someone who can only view is not offered to restore', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  server.setOthersRole(alice.session.workspace, 'view')
  const { page } = bob
  await openHistory(bob)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await expect(shown(page)).toContainText('Doors open at 8.')
  await expect(shown(page).getByRole('button', { name: /Restore|Revert|Undo|More actions for/ })).toHaveCount(0)
})

test("the clock above a file opens the file's history", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('chapters/rooms.typ', 'Twelve rooms.\n')
  await alice.commit('Count the rooms')
  await alice.open('main.typ')

  const { page } = alice
  await page.getByRole('button', { name: 'File history' }).click()
  await expect(version(page, 'Change main.typ, chapters/rooms.typ')).toBeVisible()
  await expect(version(page, 'Count the rooms')).toHaveCount(0)
  await page.getByRole('button', { name: 'Remove @main.typ' }).click()
  await expect(version(page, 'Count the rooms')).toBeVisible()
})

test('the whole workspace is restored without committing it', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= New\n')
  await alice.replace('extra.typ', 'Extra.\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await shown(page).getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Restore whole workspace' }).click()
  await page.getByRole('alertdialog', { name: 'Restore the whole workspace?' }).getByRole('button', { name: 'Restore workspace' }).click()
  await expect(page.getByText('Restored the whole workspace')).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe(FILES['main.typ'])
  await openList(page)
  await expect(version(page, 'Saved copies of 2 files')).toBeVisible()
  // Nothing was committed.
  await expect(versions(page).getByRole('row', { name: 'Rewrite' })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Open Changes' }).click()
  await expect(page).toHaveURL((url) => !url.searchParams.has('commit'))
  await expect(page.getByRole('group', { name: 'Changes', exact: true })).toContainText('extra.typ')
})

test("others' edits are not replaced unasked when what was there can't be read", async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.replace('main.typ', "Bob's draft.\n")

  const { page } = alice
  await page.route('**/open-commit', (route) => route.fulfill({ status: 500, json: { error: 'Broken' } }))
  await openHistory(alice)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await expect(shown(page).getByRole('button', { name: 'Revert main.typ' })).toBeEnabled()
  await restoreFile(page, 'main.typ')
  await expect(page.getByRole('alertdialog', { name: 'Replace newer edits?' })).toContainText('main.typ changed since you opened this version, with edits by Bob')
  expect(await alice.savedText('main.typ')).toBe("Bob's draft.\n")
})

test('restoring one file still warns about newer edits to the others', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await alice.replace('main.typ', '= New\n')
  await alice.commit('Rewrite')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  await expect(shown(page).getByRole('button', { name: 'Revert main.typ' })).toBeEnabled()
  await bob.replace('chapters/rooms.typ', "Bob's rooms.\n")

  await restoreFile(page, 'main.typ')
  await expect(page.getByText('Restored main.typ')).toBeVisible()
  await openList(page)
  await expect(version(page, 'Saved copy of main.typ')).toBeVisible()
  await page.keyboard.press('Escape')
  await restoreFile(page, 'chapters/rooms.typ')
  await expect(page.getByRole('alertdialog', { name: 'Replace newer edits?' })).toContainText('chapters/rooms.typ changed since you opened this version, with edits by Bob')
  expect(await alice.savedText('chapters/rooms.typ')).toBe("Bob's rooms.\n")
})

test('edits of a session that starts while a version is open are not replaced unasked', async ({ openWorkspace }) => {
  const [reader, writer] = await openWorkspace(FILES, 'Alice', 'Bob')
  const { page } = reader
  await openHistory(reader)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  const more = shown(page).getByRole('button', { name: 'More actions for main.typ' })
  await more.click()
  await expect(page.getByRole('menuitem', { name: 'Restore this version' })).toBeEnabled()
  await page.keyboard.press('Escape')
  const [bob] = await writer.startEditing([writer])
  await bob.replace('main.typ', "Bob's draft.\n")

  await restoreFile(page, 'main.typ')
  await expect(page.getByRole('alertdialog', { name: 'Replace newer edits?' })).toContainText('with edits by Bob')
  expect(await bob.savedText('main.typ')).toBe("Bob's draft.\n")
})

test('both sides of a conflict in a renamed file can be restored in turn', async ({ startSession, server }) => {
  const text = (end: string) => `Alpha\nBravo\nCharlie\n${end}\n`
  const [alice] = await startSession({ 'draft.typ': text('Delta') }, 'Alice')
  await alice.rename('draft.typ', 'final.typ')
  await alice.replace('final.typ', text('Mine'))
  server.push(alice.session.repo, { 'draft.typ': text('Theirs') })
  await alice.settle('final.typ', 'mine')
  await alice.commit('Settle')
  // Another file gets the name that main had for it.
  await alice.replace('draft.typ', 'Another draft.\n')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Settle')
  for (const [who, end] of [
    ['Outsider', 'Theirs'],
    ['Alice', 'Mine'],
  ]) {
    await shown(page).getByRole('group', { name: who }).getByRole('button', { name: 'Restore this' }).click()
    await confirmRestore(page)
    await expect.poll(() => alice.savedText('final.typ')).toBe(text(end))
  }
  expect(await alice.savedText('draft.typ')).toBe('Another draft.\n')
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
  await look(page, 'Settle the time')
  const ours = shown(page).getByRole('group', { name: 'Alice' })
  const theirs = shown(page).getByRole('group', { name: 'Outsider' })
  await expect(shown(page)).toContainText('Doors open at 7.')
  await expect(shown(page).getByText('Doors open at 9.')).toHaveCount(2)
  await expect(shown(page)).toContainText('Committed result')

  await ours.getByRole('button', { name: 'Restore this' }).click()
  await confirmRestore(page)
  await expect.poll(() => alice.savedText('main.typ')).toContain('Doors open at 7.')
  await theirs.getByRole('button', { name: 'Restore this' }).click()
  await confirmRestore(page)
  await expect.poll(() => alice.savedText('main.typ')).toContain('Doors open at 9.')
})

test("every conflict a commit settled is shown when filtered to one file, also where main's deletion was kept", async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.replace('chapters/rooms.typ', 'Sixteen rooms.\n')
  server.push(alice.session.repo, { 'main.typ': '= Handbook\n\nDoors open at 9.\n', 'chapters/rooms.typ': null })
  await alice.settle('chapters/rooms.typ', 'theirs')
  await alice.settle('main.typ', 'mine')
  await alice.commit('Settle both')

  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'File history' }).click()
  await versions(page).waitFor()
  await look(page, 'Settle both')
  // The other file is as it was on main.
  await expect(shown(page).locator('header').first()).toContainText('1 changed file+')
  await expect(shown(page).locator('header').first()).not.toContainText('Settled-conflict')
  await expect(shown(page).getByRole('button', { name: 'Restore file main.typ' })).toBeEnabled()
  await shown(page).getByRole('button', { name: 'chapters/rooms.typ', exact: true }).click()
  const ours = shown(page).getByRole('group', { name: 'Alice' }).last()
  await expect(ours).toBeVisible()
  await expect(shown(page).getByRole('button', { name: 'Restore file chapters/rooms.typ' })).toHaveCount(0)
  await expect(shown(page).getByRole('link', { name: 'Open file main.typ' })).toHaveCount(1)
  await expect(shown(page).getByRole('link', { name: 'Open file chapters/rooms.typ' })).toHaveCount(0)
  await ours.getByRole('button', { name: 'Restore this' }).click()
  await confirmRestore(page)
  await expect(page.getByText('Restored rooms.typ')).toBeVisible()
  expect(await alice.savedText('chapters/rooms.typ')).toBe('Sixteen rooms.\n')
  await expect(page.getByText('Commit to add it to main.')).toBeVisible()
  await page.getByRole('button', { name: 'Open Changes' }).click()
  await expect(page.getByRole('group', { name: 'Changes', exact: true })).toContainText('rooms.typ')
})

test('the whole workspace is shown at the commit of the open tab, with its preview', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Zoo guide.\n#include "part.typ"\n', 'part.typ': 'Sixteen badgers.\n' }, 'Alice')
  await alice.replace('part.typ', 'Forty otters.\n')
  await alice.commit('Swap the animals')

  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ, part.typ')
  const preview = alice.preview
  await expect(preview).toContainText('badgers', LOADING)
  await expect(preview).not.toContainText('otters')

  await page.getByRole('row', { name: 'part.typ' }).click()
  const editor = alice.content
  await expect(editor).toContainText('Sixteen badgers.')
  await editor.click()
  await page.keyboard.type('Changed ')
  await expect(editor).toHaveText('Sixteen badgers.')
  expect(await alice.savedText('part.typ')).toBe('Forty otters.\n')

  // It is only this person's view, and it survives a reload.
  await page.reload()
  await expect(editor).toHaveText('Sixteen badgers.')
  await page.getByRole('link', { name: 'Open current file' }).click()
  await expect(editor).toHaveText('Forty otters.')
  await expect(preview).toContainText('otters', { timeout: 60_000 })
  await editor.click()
  await page.keyboard.type('Now ')
  await expect(editor).toContainText('Now ')
  await page.goBack()
  await expect(editor).toHaveText('Sixteen badgers.')
})

test("a commit's preview doesn't have what was just typed", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Sixteen badgers.\n' }, 'Alice')
  const { page, preview } = alice
  await alice.open('main.typ')
  await look(page, 'Change main.typ')
  await expect(preview).toContainText('badgers', LOADING)
  await page.getByRole('tab', { name: /^main.typ/ }).click()
  await alice.typeAtEndOf(1, ' Forty otters.')
  await expect(preview).toContainText('otters')
  // Before the autosave, while the file saved last is still the commit's.
  await page.getByRole('tab', { name: /^Change main.typ/ }).click()
  await expect(page.getByText(/^main\.typ at /)).toBeVisible()
  await expect(preview).not.toContainText('otters')
  await expect(preview).toContainText('badgers')
  await page.getByRole('tab', { name: /^main.typ/ }).click()
  await expect(preview).toContainText('otters')
})

test("keeping a commit's preview keeps the file it shows", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await alice.open('chapters/rooms.typ')
  await look(page, 'Change main.typ, chapters/rooms.typ')
  // The one shown before, if the commit has it.
  await expect(page.getByText(/^chapters\/rooms\.typ at /)).toBeVisible()
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await page.getByRole('button', { name: /^Close Change main/ }).click()
  await alice.fileRow('main.typ').click()
  await expect(page.getByText('chapters/rooms.typ', { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Keep previewing this file' })).toHaveAttribute('aria-pressed', 'true')
})

test("an old file that doesn't compile doesn't show another file's pages", async ({ startSession }) => {
  const [alice] = await startSession({ 'good.typ': 'Sixteen badgers.\n', 'broken.typ': '#include "gone.typ"\n', 'notes.md': 'Notes\n' }, 'Alice')

  const { page } = alice
  await openHistory(alice)
  await openAt(alice, 'Change good.typ, broken.typ, notes.md', 'good.typ')
  const preview = alice.preview
  await expect(preview).toContainText('badgers', LOADING)
  await page.getByRole('row', { name: 'broken.typ' }).click()
  await expect(page.getByText('1 error', { exact: true })).toBeVisible(LOADING)
  await expect(page.getByRole('row', { name: 'broken.typ' }).getByRole('img', { name: 'Has errors' })).toBeVisible()
  await expect(page.locator('.cm-lintRange-error')).toHaveText('"gone.typ"')
  await expect(preview).not.toContainText('badgers')
  // The preview stays on the broken file beside one without pages, and so does its error.
  await page.getByRole('row', { name: 'notes.md' }).click()
  await expect(page.locator('.cm-content')).toContainText('Notes')
  await expect(page.getByText('1 error', { exact: true })).toBeVisible()
  await page.getByRole('row', { name: 'good.typ' }).click()
  await expect(preview).toContainText('badgers')
  await expect(page.getByText('1 error', { exact: true })).toBeHidden()
  await expect(page.getByRole('img', { name: 'Has errors' })).toHaveCount(0)
})

test('an older version can be chosen and read in a short window', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  const message = `Add the doors ${'and where to wait, '.repeat(40)}and who to ask`
  await alice.commit(message)
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 8.\n')
  await alice.commit('Open later')

  const { page } = alice
  await page.setViewportSize({ width: 1100, height: 270 })
  await openHistory(alice)
  await expect(version(page, 'Open later')).toBeInViewport({ ratio: 1 })
  await version(page, message).click()
  const files = page.getByRole('group', { name: 'Commit', exact: true })
  await files.getByRole('row', { name: 'main.typ' }).click()
  await expect(shown(page)).toHaveAccessibleName(message)
  await expect(shown(page).getByRole('heading', { name: message })).toBeVisible()
  await shown(page).getByText('Doors open at 7.').scrollIntoViewIfNeeded()
  await expect(shown(page).getByText('Doors open at 7.')).toBeInViewport({ ratio: 1 })
})

test('an address from before the history moved into the editor still works', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  await openHistory(alice)
  await look(page, 'Change main.typ, chapters/rooms.typ')
  const id = new URL(page.url()).searchParams.get('commit')!
  await page.goto(`/w/${alice.session.workspace}/history?entry=${id}`)
  await expect(shown(page)).toHaveAccessibleName('Change main.typ, chapters/rooms.typ')
  await page.goto(`/w/${alice.session.workspace}/history/${id}?file=chapters/rooms.typ`)
  await expect(page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await expect(alice.content).toHaveText('Fifteen rooms.')
})

test('the files of an old version are only its own, and pointing at one loads its old text', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes.md': 'Notes' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByLabel('Folder name').fill('drafts')
  await page.keyboard.press('Enter')
  await expect(alice.fileRow('drafts')).toBeVisible()
  // The version doesn't change the notes, so showing it hasn't read them.
  await alice.replace('main.typ', 'Main, edited')
  await alice.commit('Edit main', 'main.typ')
  await openHistory(alice)
  await look(page, 'Edit main')
  await expect(alice.fileRow('notes.md')).toBeVisible()
  await expect(alice.fileRow('drafts')).toHaveCount(0)

  const loaded = page.waitForResponse(/\/history\/[^/]+\/files\/notes\.md$/, { timeout: 10_000 })
  await alice.fileRow('notes.md').hover()
  expect((await loaded).ok()).toBe(true)
})

test('Ctrl+O in an old version finds a file that was renamed since', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'one.typ': 'one', 'two.typ': 'two' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.useVim()
  await bob.open('two.typ')
  await alice.open('one.typ')
  await openList(page)
  await openAt(alice, 'Change one.typ, two.typ', 'one.typ')
  await expect(page.getByRole('link', { name: 'Open current file' })).toBeVisible()
  await expect(alice.content).toHaveText('one')
  await alice.content.click()
  await page.keyboard.type(':e two.typ')
  await page.keyboard.press('Enter')
  await expect(alice.content).toHaveText('two')

  await bob.rename('one.typ', 'first.typ')
  await expect(bob.fileRow('first.typ')).toBeVisible()
  // Time for word of it to reach Alice, whose page shows nothing of it.
  await page.waitForTimeout(1000)
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('one')
  await expect(page).toHaveURL(/one\.typ/)
})

test('an old version and the current files each have places of their own for Ctrl+O', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'one', 'two.typ': 'two' }, 'Alice')
  const { page } = alice
  const go = async (path: string, text: string) => {
    await alice.content.click()
    await page.keyboard.type(`:e ${path}`)
    await page.keyboard.press('Enter')
    await expect(alice.content).toHaveText(text)
  }
  await alice.useVim()
  await alice.open('one.typ')
  // Nobody edits, so the old version has the same text.
  await alice.chooseFromMore('Stop editing')
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await go('two.typ', 'two')
  await openList(page)
  await openAt(alice, 'Change one.typ, two.typ', 'two.typ')
  const openCurrent = page.getByRole('link', { name: 'Open current file' })
  await expect(openCurrent).toBeVisible()
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('two')

  await go('one.typ', 'one')
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('two')
  await expect(openCurrent).toBeVisible()

  await openCurrent.click()
  await expect(openCurrent).toHaveCount(0)
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('one')
})

for (const editing of [true, false]) {
  test(`Ctrl+O goes to the file that was open before an old version, ${editing ? 'while' : 'without'} editing`, async ({ startSession }) => {
    const [alice] = await startSession({ 'one.typ': 'one', 'two.typ': 'two\nmore', 'three.typ': 'three' }, 'Alice')
    const { page } = alice
    const line = page.locator('.cm-activeLine')
    await alice.useVim()
    await alice.open('one.typ')
    if (!editing) {
      await alice.chooseFromMore('Stop editing')
      await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
    }
    await alice.content.click()
    await page.keyboard.type(':e two.typ')
    await page.keyboard.press('Enter')
    await expect(alice.content).toContainText('more')
    await alice.content.click()
    // Not a jump of its own, as G would be.
    await page.keyboard.press('j')
    await expect(line).toHaveText('more')

    await openList(page)
    await openAt(alice, 'Change one.typ, two.typ, three.typ', 'three.typ')
    const openCurrent = page.getByRole('link', { name: 'Open current file' })
    await expect(alice.content).toHaveText('three')
    await openCurrent.click()
    await expect(openCurrent).toHaveCount(0)
    await expect(alice.content).toHaveText('three')

    await alice.content.click()
    await page.keyboard.press('Control+o')
    await expect(line).toHaveText('more')
    await page.keyboard.press('Control+i')
    await expect(alice.content).toHaveText('three')
  })
}

test("a commit that isn't there says so without asking again", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page, session } = alice
  const missing = '0'.repeat(40)
  let asked = 0
  page.on('request', (request) => void (request.url().endsWith(`/history/${missing}/files`) && asked++))
  await page.goto(`${session.page('main.typ')}?commit=${missing}`)
  await expect(page.getByText("Couldn't open that version")).toBeVisible()
  expect(asked).toBe(1)
})

test('an older version still opens when the connection drops while it loads', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page, session } = alice
  const { commit } = await (await page.context().request.get(`${session.api.replace(/\/sessions\/.*/, '')}/main`)).json()
  await alice.replace('main.typ', '= Handbook\n\nDoors open at 7.\n')
  await alice.commit('Open earlier')
  let asked = 0
  // The first is before the page shows, and nothing asks again for that one.
  await page.route(`**/history/${commit}/files`, (route) => (++asked <= 2 ? route.abort('connectionfailed') : route.continue()))
  await page.goto(`${session.page('main.typ')}?commit=${commit}`)
  await expect(page.locator('.cm-content').first()).toContainText('Doors open at 8.')
  expect(asked).toBe(3)
})
