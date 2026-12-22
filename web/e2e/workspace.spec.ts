/** The workspace screen: its files, its palette and what the preview shows. */
import { readFileSync } from 'node:fs'

import { expect, expectText, test, tick } from './support/fixtures.ts'

test('files and whole folders can be moved', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro', 'drafts/end.typ': 'End' }, 'Alice')
  await alice.open('drafts/intro.typ')
  const files = alice.page.getByRole('treegrid', { name: 'Files' })
  const choose = async (row: string, action: string) => {
    await files.getByRole('row', { name: row }).click({ button: 'right' })
    await alice.page.getByRole('menuitem', { name: action, exact: true }).click()
  }

  const keep = alice.page.getByRole('button', { name: 'Keep previewing this file' })
  await keep.click()
  await choose('drafts', 'Rename')
  await alice.page.getByLabel('New name').fill('chapters')
  await alice.page.keyboard.press('Enter')
  await expect(alice.page).toHaveURL(/chapters(\/|%2F)intro\.typ/)

  // The pinned preview follows too.
  await alice.open('main.typ')
  await expect(keep).toHaveAttribute('aria-pressed', 'true')
  await expect(alice.preview.getByText('Intro')).toBeAttached({ timeout: 60_000 })

  await choose('end.typ', 'Move')
  await alice.page.getByLabel('New path').fill('end.typ')
  await alice.page.keyboard.press('Enter')
  // Reading it before it has moved fails rather than giving another text.
  await expect(async () => expect(await alice.savedText('end.typ')).toBe('End')).toPass({ timeout: 20_000 })
  expect(await alice.savedText('chapters/intro.typ')).toBe('Intro')

  // Until the move is committed, the branch still has the file under its old name.
  await alice.page.getByRole('button', { name: 'More', exact: true }).click()
  await alice.page.getByRole('menuitem', { name: 'Stop editing' }).click()
  await expect(files.getByRole('row', { name: 'drafts' })).toBeVisible()
  await expect(alice.preview.getByText('Intro')).toBeAttached({ timeout: 60_000 })
})

test('icons beside a name too long to fit line up with the others', async ({ startSession }) => {
  const long = 'online-power-round-answer-sheets-for-every-room'
  const [alice] = await startSession({ 'main.typ': 'Main', 'letters/a.typ': 'A', [`${long}/b.typ`]: 'B' }, 'Alice')
  await alice.open('main.typ')
  const files = alice.page.getByRole('treegrid', { name: 'Files' })
  const icons = (row: string) =>
    files.getByRole('row', { name: row }).locator('svg').evaluateAll((all) => all.map((icon) => [icon.getBoundingClientRect().x, icon.getBoundingClientRect().width]))
  expect(await icons(long)).toEqual(await icons('letters'))
})

test('Enter does not create a file while the search is still running', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Project overview' }, 'Alice')
  await alice.open('main.typ')
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  await alice.page.route('**/search?*', async (route) => {
    await held
    await route.continue()
  })
  await alice.page.keyboard.press('Control+p')
  const palette = alice.page.getByRole('dialog')
  await alice.page.keyboard.type('Project overview')
  await expect(palette.getByText('Searching…')).toBeVisible()
  await alice.page.keyboard.press('Enter')
  answer()
  await expect(palette.getByText('other.typ:1')).toBeVisible()
  await alice.page.keyboard.press('Enter')
  await expect(alice.page).toHaveURL(/other\.typ/)
})

test("pages of a draft go away with it when the branch's file has errors", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '#missing' }, 'Alice')
  await alice.open('main.typ')
  const problems = alice.page.getByText('1 error', { exact: true })
  const pages = alice.page.locator('.typst-pages .sheet')
  await expect(problems).toBeVisible()
  await alice.deleteLastCharacters(1, '#missing'.length)
  await alice.type('Fixed')
  await expect(pages).toHaveCount(1)
  await expect(problems).toHaveCount(0)

  await alice.page.keyboard.press('Control+Shift+p')
  await alice.page.keyboard.type('Stop editing')
  await alice.page.keyboard.press('Enter')
  await expect(problems).toBeVisible()
  await expect(pages).toHaveCount(0)
})

test("a colleague's name can be read on the first line", async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Alpha' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.typeAtEndOf(1, '!')
  const name = bob.page.locator('.cm-ySelectionInfo')
  await expect(name).toHaveText('Alice')
  const top = (await bob.page.locator('.cm-scroller').boundingBox())!.y
  expect((await name.boundingBox())!.y).toBeGreaterThanOrEqual(top)
})

test('committing starts with a drafted description, and keeps what you type instead', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  let drafts = 0
  let answer = () => {}
  let held = Promise.resolve()
  await page.route('**/draft', async (route) => {
    drafts++
    await held
    const { paths } = route.request().postDataJSON() as { paths: string[] }
    await route.fulfill({ json: { text: `Draft for ${paths.join(' and ')}` } })
  })
  for (const path of ['main.typ', 'other.typ']) {
    await alice.open(path)
    await alice.typeAtEndOf(1, ' more')
    await expect.poll(() => alice.savedText(path)).toMatch(/ more$/)
  }

  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const field = panel.getByLabel('What changed')
  await expect(field).toHaveValue('Draft for main.typ and other.typ')

  // Someone else's later change to a chosen file is drafted too.
  await bob.open('main.typ')
  await bob.typeAtEndOf(1, ' again')
  await expect.poll(() => drafts).toBeGreaterThan(1)
  await expect(field).toHaveValue(/^Draft /)

  // Another choice of files gets its own draft, and committing never waits for it.
  held = new Promise((resolve) => (answer = resolve))
  await tick(panel, 'other.typ')
  await expect(field).toHaveValue('')
  await expect(panel.getByRole('button', { name: 'Commit 1 file to main' })).toBeEnabled()

  await field.fill('Mine')
  answer()
  await tick(panel, 'other.typ')
  await page.waitForTimeout(500)
  await expect(field).toHaveValue('Mine')

  // A look at the files keeps it.
  const sidebar = page.getByRole('radiogroup', { name: 'Sidebar' })
  await sidebar.getByText('Files').click()
  await expect(field).toBeHidden()
  await sidebar.getByText('Changes').click()
  await expect(field).toHaveValue('Mine')
})

test("an admin turns drafted descriptions off in the workspace's settings", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const openSettings = async () => {
    await page.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Workspace settings…' }).click()
    return page.getByRole('dialog', { name: 'Workspace settings' }).getByRole('switch', { name: 'Draft commit descriptions' })
  }
  const drafts = await openSettings()
  await expect(drafts).toBeChecked()
  await drafts.click({ force: true })
  await expect(drafts).not.toBeChecked()
  // Saving doesn't take the focus away, so the keyboard still closes the window.
  await expect(drafts).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(drafts).toBeHidden()

  await page.reload()
  await expect(await openSettings()).not.toBeChecked()
})

test('you see who else is here, and which file each has open', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  const row = (name: string) => alice.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name })
  const here = alice.page.getByRole('group', { name: 'People here' })
  await expect(row('main.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await expect(row('main.typ').getByRole('img', { name: 'Alice' })).toHaveCount(0)
  await expect(here.getByRole('img', { name: 'Bob' }).first()).toBeVisible()

  await bob.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'other.typ' }).click()
  await expect(row('other.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await expect(row('main.typ').getByRole('img', { name: 'Bob' })).toHaveCount(0)

  // With only the preview shown, it's the file in the preview.
  await bob.page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await bob.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' }).click()
  await expect(row('main.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await bob.page.getByRole('button', { name: 'Show only the preview' }).click()
  await expect(row('other.typ').getByRole('img', { name: 'Bob' })).toBeVisible()

  await bob.page.close()
  await expect(row('other.typ').getByRole('img', { name: 'Bob' })).toHaveCount(0)
  await expect(here).toHaveCount(0)
})

test('a narrow title bar with many people in it keeps the file tree button clickable', async ({ startSession }) => {
  const people = await startSession({ 'main.typ': 'Main' }, 'Alice', 'Bob', 'Carol', 'Dan', 'Erin', 'Frank')
  await Promise.all(people.map((p) => p.open('main.typ')))
  const { page } = people[0]
  await expect(page.getByRole('group', { name: 'People here' }).getByRole('img', { name: 'Bob' }).first()).toBeVisible()
  await page.setViewportSize({ width: 320, height: 600 })
  await page.getByRole('button', { name: 'Hide files' }).click()
  await expect(page.getByRole('treegrid', { name: 'Files' })).toBeHidden()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('open files stay in their tabs while a commit is looked at', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('other.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.open('main.typ')
  await page.getByRole('button', { name: /, history$/ }).click()
  await page.getByRole('row', { name: 'Change main.typ, other.typ' }).click()
  await expect(page.getByRole('tab')).toHaveText([/other\.typ/, /main\.typ/, /Change main/])
  // Closing the file behind it leaves the commit open.
  await page.getByRole('button', { name: 'Close main.typ' }).click()
  await expect(page.getByRole('article')).toBeVisible()
  await expect(page.getByRole('tab')).toHaveText([/other\.typ/, /Change main/])
  await page.getByRole('button', { name: /^Close Change main/ }).click()
  await expect(page.locator('.cm-content')).toContainText('Other')
  await expect(page.getByRole('tab')).toHaveText([/other\.typ/])
})

test('open files are still there after a visit to the list of workspaces', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('other.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.open('main.typ')
  await page.getByRole('navigation', { name: 'Location' }).getByRole('link').first().click()
  await page.getByRole('link', { name: alice.session.workspacePage.split('/').at(-1)! }).click()
  await expect(page.getByRole('tab')).toHaveText([/other\.typ/, /main\.typ/])
})

test("a new workspace takes its repository's name, also in its address", async ({ server, signIn }) => {
  const name = `New_${crypto.randomUUID().slice(0, 8)}.docs`
  server.createRemote(`bmt/${name}`, { 'main.typ': 'Main' })
  const { page } = await signIn('Alice')
  await page.goto('/')
  await page.getByRole('button', { name: 'New workspace' }).click()
  await page.getByLabel('Repository').fill(`bmt/${name}`)
  await page.getByRole('button', { name: 'Add workspace' }).click()
  await page.getByRole('link', { name }).click()
  await expect(page).toHaveURL(new RegExp(`/w/${name}(\\?|$)`))
  const location = page.getByRole('navigation', { name: 'Location' })
  await expect(location).toHaveText(`bmt/${name}`)
  await expect(page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' })).toBeVisible()

  // Reloading asks the server for an address with a dot in it.
  await page.reload()
  await expect(page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' })).toBeVisible()

  // Another capitalization is the same workspace, still being edited.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Commit' })).toBeVisible()
  await page.goto(`/w/${name.toLowerCase()}?file=main.typ`)
  await expect(page).toHaveURL(new RegExp(`/w/${name}\\?file=main.typ$`))
  await expect(page.getByRole('button', { name: 'Commit' })).toBeVisible()
  await page.goto(`/W/${name.toLowerCase()}/history`)
  await expect(page).toHaveURL(new RegExp(`/w/${name}(\\?|$)`))
})

test('the sidebar counts the changed lines of each file, and opens them all in one tab', async ({ startSession }) => {
  const long = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n')
  const [alice, bob] = await startSession({ 'main.typ': long, 'old.typ': 'One\nTwo', 'dir/moved.typ': 'Same' }, 'Alice', 'Bob')
  const { page, session } = alice
  const { api } = session
  await alice.open('main.typ')
  await alice.typeAtEndOf(2, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toContain('Line 2 edited')
  const { request } = page.context()
  expect((await request.delete(`${api}/files/old.typ`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/new.typ`, { data: 'A\nB\nC\n' })).ok()).toBe(true)
  expect((await request.put(`${api}/files/data.bin`, { data: Buffer.from([0xff, 0xfe, 0x00]) })).ok()).toBe(true)
  expect((await request.post(`${api}/rename`, { data: { from: 'dir/moved.typ', to: 'moved.typ' } })).ok()).toBe(true)

  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const file = (name: string) => panel.getByRole('row', { name, exact: true })
  const counts = (name: string) => file(name).getByRole('img', { name: /added, \d+ removed/ })
  await expect(panel.getByLabel('What changed')).toBeFocused()
  await expect(counts('main.typ')).toHaveAccessibleName('1 added, 1 removed')
  await expect(counts('old.typ')).toHaveAccessibleName('0 added, 2 removed')
  await expect(counts('new.typ')).toHaveAccessibleName('3 added, 0 removed')
  await expect(counts('moved.typ')).toBeHidden()
  await expect(file('moved.typ').getByRole('img', { name: 'moved from dir/moved.typ' })).toBeVisible()
  await expect(counts('data.bin')).toBeHidden()

  // All of them open in one tab, at the file that was clicked, and it stays ticked.
  const changesIn = (path: string) => page.getByRole('region', { name: `Changes in ${path}` })
  await file('main.typ').click()
  await expect(changesIn('main.typ')).toContainText('Line 2 edited')
  await expect(changesIn('main.typ')).toContainText('15 unchanged lines')
  await expect(changesIn('moved.typ')).toContainText('Moved without other changes.')
  await expect(changesIn('data.bin')).toContainText("This isn't a text file")
  await expect(changesIn('old.typ')).toContainText('Two')
  await expect(changesIn('old.typ').getByRole('button', { name: /^Edit file/ })).toBeHidden()
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeChecked()

  await page.setViewportSize({ width: 1400, height: 400 })
  await file('old.typ').click()
  await expect(changesIn('old.typ').getByText('Two')).toBeInViewport()
  await expect(changesIn('data.bin').getByText("This isn't a text file")).not.toBeInViewport()
  await file('data.bin').click()
  await expect(changesIn('data.bin').getByText("This isn't a text file")).toBeInViewport()
  await page.setViewportSize({ width: 1400, height: 850 })

  // They follow what others type meanwhile.
  await bob.open('main.typ')
  await bob.typeAtEndOf(3, ' by Bob')
  await expect(changesIn('main.typ')).toContainText('Line 3 by Bob')
  await expect(counts('main.typ')).toHaveAccessibleName('2 added, 2 removed')

  // Editing the file leaves the list open.
  await page.getByRole('button', { name: 'Edit file main.typ' }).click()
  await expect(changesIn('main.typ')).toBeHidden()
  await expect(page.locator('.cm-content')).toContainText('Line 2 edited')
  await expect(file('main.typ')).toBeVisible()

  await panel.getByRole('button', { name: 'Commit 5 files to main' }).click()
  await expect(panel).toContainText('No changes')
})

test('a rename while the changes are open keeps the file open and unticked', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Main edited')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const message = panel.getByLabel('What changed')
  await expect(message).toBeFocused()
  await page.locator('.cm-content').click()
  await expect(message).not.toBeFocused()
  await page.getByRole('button', { name: 'Commit 1', exact: true }).click()
  await expect(message).toBeFocused()

  await tick(panel, 'main.typ')
  await panel.getByRole('row', { name: 'main.typ', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Changes in main.typ' })).toBeVisible()
  await bob.rename('main.typ', 'moved.typ')
  await expect(page.getByRole('region', { name: 'Changes in moved.typ' })).toBeVisible()
  await expect(panel.getByRole('checkbox', { name: 'moved.typ', exact: true })).not.toBeChecked()
  await page.getByRole('button', { name: 'Edit file moved.typ' }).click()
  await expect(page.locator('.cm-content')).toContainText('Main edited')
  await expect(page.getByRole('tab', { name: 'main.typ' })).toBeHidden()
})

test("a folder's checkbox takes every changed file in it", async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'A', 'guides/b.typ': 'B', 'guides/same.typ': 'Same' }, 'Alice')
  const { page, session } = alice
  const { request } = page.context()
  for (const path of ['main.typ', 'guides/a.typ', 'guides/b.typ']) {
    expect((await request.put(`${session.api}/files/${path}`, { data: 'New' })).ok()).toBe(true)
  }
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  await expect(panel.getByRole('row', { name: 'b.typ', exact: true })).toBeVisible()
  await expect(panel.getByRole('row', { name: 'same.typ', exact: true })).toBeHidden()

  await tick(panel, 'guides/b.typ')
  await expect(panel.getByRole('checkbox', { name: 'guides', exact: true })).toHaveJSProperty('indeterminate', true)
  await tick(panel, 'guides')
  await expect(panel.getByRole('checkbox', { name: 'guides/b.typ', exact: true })).toBeChecked()
  await tick(panel, 'guides')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('Committed to main').last()).toBeVisible()
  expect(server.read(session.repo, 'main.typ')).toBe('New')
  expect(server.read(session.repo, 'guides/a.typ')).toBe('A')
})

test('a deleted file and the folder that took its name each have a row', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', notes: 'Old notes' }, 'Alice')
  const { page, session: { api } } = alice
  const request = page.context().request
  expect((await request.delete(`${api}/files/notes`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/notes/a.typ`, { data: 'New notes' })).ok()).toBe(true)
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const rows = panel.getByRole('row', { name: 'notes', exact: true })
  await expect(rows).toHaveCount(2)
  await rows.last().click()
  await expect(page).toHaveURL(/changes=notes(&|$)/)
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeVisible()
  await rows.first().click()
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeHidden()
})

test('a deleted folder has no actions for the file that took its name', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes/a.typ': 'Old notes' }, 'Alice')
  const { page, session: { api } } = alice
  const request = page.context().request
  expect((await request.delete(`${api}/files/notes/a.typ`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/notes`, { data: 'New notes' })).ok()).toBe(true)
  await alice.open('main.typ')
  const rows = page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'notes', exact: true })
  await expect(rows).toHaveCount(2)
  const rename = page.getByRole('menuitem', { name: 'Rename' })
  await rows.first().click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'New file' })).toBeVisible()
  await expect(rename).toHaveCount(0)
  await page.keyboard.press('Escape')
  await rows.last().click({ button: 'right' })
  await rename.click()
  await expect(page.getByLabel('New name')).toHaveCount(1)
  await page.getByLabel('New name').fill('moved.typ')
  await page.keyboard.press('Enter')
  await expect.poll(() => alice.savedText('moved.typ')).toBe('New notes')
})

test('renaming a folder leaves its unticked deleted file unticked', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'A', 'guides/gone.typ': 'Gone' }, 'Alice')
  const { page } = alice
  await alice.remove('guides/gone.typ')
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const gone = panel.getByRole('checkbox', { name: 'guides/gone.typ', exact: true })
  await expect(gone).toBeChecked()
  await tick(panel, 'guides/gone.typ')

  await page.getByText('Files', { exact: true }).click()
  await page.getByRole('row', { name: 'guides', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('docs')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('row', { name: 'docs', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^Commit/ }).click()
  await expect(panel.getByRole('checkbox', { name: 'docs/a.typ', exact: true })).toBeChecked()
  await expect(gone).not.toBeChecked()
})

test('the sidebar counts the changed lines of each file, and opens them all in one tab', async ({ startSession }) => {
  const long = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n')
  const [alice, bob] = await startSession({ 'main.typ': long, 'old.typ': 'One\nTwo', 'dir/moved.typ': 'Same' }, 'Alice', 'Bob')
  const { page, session } = alice
  const { api } = session
  await alice.open('main.typ')
  await alice.typeAtEndOf(2, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toContain('Line 2 edited')
  const { request } = page.context()
  expect((await request.delete(`${api}/files/old.typ`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/new.typ`, { data: 'A\nB\nC\n' })).ok()).toBe(true)
  expect((await request.put(`${api}/files/data.bin`, { data: Buffer.from([0xff, 0xfe, 0x00]) })).ok()).toBe(true)
  expect((await request.post(`${api}/rename`, { data: { from: 'dir/moved.typ', to: 'moved.typ' } })).ok()).toBe(true)

  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const file = (name: string) => panel.getByRole('row', { name, exact: true })
  const counts = (name: string) => file(name).getByRole('img', { name: /added, \d+ removed/ })
  await expect(panel.getByLabel('What changed')).toBeFocused()
  await expect(counts('main.typ')).toHaveAccessibleName('1 added, 1 removed')
  await expect(counts('old.typ')).toHaveAccessibleName('0 added, 2 removed')
  await expect(counts('new.typ')).toHaveAccessibleName('3 added, 0 removed')
  await expect(counts('moved.typ')).toBeHidden()
  await expect(file('moved.typ').getByRole('img', { name: 'moved from dir/moved.typ' })).toBeVisible()
  await expect(counts('data.bin')).toBeHidden()

  // All of them open in one tab, at the file that was clicked, and it stays ticked.
  const changesIn = (path: string) => page.getByRole('region', { name: `Changes in ${path}` })
  await file('main.typ').click()
  await expect(changesIn('main.typ')).toContainText('Line 2 edited')
  await expect(changesIn('main.typ')).toContainText('15 unchanged lines')
  await expect(changesIn('moved.typ')).toContainText('Moved without other changes.')
  await expect(changesIn('data.bin')).toContainText("This isn't a text file")
  await expect(changesIn('old.typ')).toContainText('Two')
  await expect(changesIn('old.typ').getByRole('button', { name: /^Edit file/ })).toBeHidden()
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeChecked()

  await page.setViewportSize({ width: 1400, height: 400 })
  await file('old.typ').click()
  await expect(changesIn('old.typ').getByText('Two')).toBeInViewport()
  await expect(changesIn('data.bin').getByText("This isn't a text file")).not.toBeInViewport()
  await file('data.bin').click()
  await expect(changesIn('data.bin').getByText("This isn't a text file")).toBeInViewport()
  await page.setViewportSize({ width: 1400, height: 850 })

  // They follow what others type meanwhile.
  await bob.open('main.typ')
  await bob.typeAtEndOf(3, ' by Bob')
  await expect(changesIn('main.typ')).toContainText('Line 3 by Bob')
  await expect(counts('main.typ')).toHaveAccessibleName('2 added, 2 removed')

  // Editing the file leaves the list open.
  await page.getByRole('button', { name: 'Edit file main.typ' }).click()
  await expect(changesIn('main.typ')).toBeHidden()
  await expect(page.locator('.cm-content')).toContainText('Line 2 edited')
  await expect(file('main.typ')).toBeVisible()

  await panel.getByRole('button', { name: 'Commit 5 files to main' }).click()
  await expect(panel).toContainText('No changes')
})

test('a rename while the changes are open keeps the file open and unticked', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Main edited')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const message = panel.getByLabel('What changed')
  await expect(message).toBeFocused()
  await page.locator('.cm-content').click()
  await expect(message).not.toBeFocused()
  await page.getByRole('button', { name: 'Commit 1', exact: true }).click()
  await expect(message).toBeFocused()

  await tick(panel, 'main.typ')
  await panel.getByRole('row', { name: 'main.typ', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Changes in main.typ' })).toBeVisible()
  await bob.rename('main.typ', 'moved.typ')
  await expect(page.getByRole('region', { name: 'Changes in moved.typ' })).toBeVisible()
  await expect(panel.getByRole('checkbox', { name: 'moved.typ', exact: true })).not.toBeChecked()
  await page.getByRole('button', { name: 'Edit file moved.typ' }).click()
  await expect(page.locator('.cm-content')).toContainText('Main edited')
  await expect(page.getByRole('tab', { name: 'main.typ' })).toBeHidden()
})

test("a folder's checkbox takes every changed file in it", async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'A', 'guides/b.typ': 'B', 'guides/same.typ': 'Same' }, 'Alice')
  const { page, session } = alice
  const { request } = page.context()
  for (const path of ['main.typ', 'guides/a.typ', 'guides/b.typ']) {
    expect((await request.put(`${session.api}/files/${path}`, { data: 'New' })).ok()).toBe(true)
  }
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  await expect(panel.getByRole('row', { name: 'b.typ', exact: true })).toBeVisible()
  await expect(panel.getByRole('row', { name: 'same.typ', exact: true })).toBeHidden()

  await tick(panel, 'guides/b.typ')
  await expect(panel.getByRole('checkbox', { name: 'guides', exact: true })).toHaveJSProperty('indeterminate', true)
  await tick(panel, 'guides')
  await expect(panel.getByRole('checkbox', { name: 'guides/b.typ', exact: true })).toBeChecked()
  await tick(panel, 'guides')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('Committed to main').last()).toBeVisible()
  expect(server.read(session.repo, 'main.typ')).toBe('New')
  expect(server.read(session.repo, 'guides/a.typ')).toBe('A')
})

test('a deleted file and the folder that took its name each have a row', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', notes: 'Old notes' }, 'Alice')
  const { page, session: { api } } = alice
  const request = page.context().request
  expect((await request.delete(`${api}/files/notes`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/notes/a.typ`, { data: 'New notes' })).ok()).toBe(true)
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const rows = panel.getByRole('row', { name: 'notes', exact: true })
  await expect(rows).toHaveCount(2)
  await rows.last().click()
  await expect(page).toHaveURL(/changes=notes(&|$)/)
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeVisible()
  await rows.first().click()
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeHidden()
})

test('a deleted folder has no actions for the file that took its name', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes/a.typ': 'Old notes' }, 'Alice')
  const { page, session: { api } } = alice
  const request = page.context().request
  expect((await request.delete(`${api}/files/notes/a.typ`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/notes`, { data: 'New notes' })).ok()).toBe(true)
  await alice.open('main.typ')
  const rows = page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'notes', exact: true })
  await expect(rows).toHaveCount(2)
  const rename = page.getByRole('menuitem', { name: 'Rename' })
  await rows.first().click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'New file' })).toBeVisible()
  await expect(rename).toHaveCount(0)
  await page.keyboard.press('Escape')
  await rows.last().click({ button: 'right' })
  await rename.click()
  await expect(page.getByLabel('New name')).toHaveCount(1)
  await page.getByLabel('New name').fill('moved.typ')
  await page.keyboard.press('Enter')
  await expect.poll(() => alice.savedText('moved.typ')).toBe('New notes')
})

test('renaming a folder leaves its unticked deleted file unticked', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'A', 'guides/gone.typ': 'Gone' }, 'Alice')
  const { page } = alice
  await alice.remove('guides/gone.typ')
  await alice.open('main.typ')
  await page.getByRole('button', { name: /^Commit/ }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  const gone = panel.getByRole('checkbox', { name: 'guides/gone.typ', exact: true })
  await expect(gone).toBeChecked()
  await tick(panel, 'guides/gone.typ')

  await page.getByText('Files', { exact: true }).click()
  await page.getByRole('row', { name: 'guides', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('docs')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('row', { name: 'docs', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^Commit/ }).click()
  await expect(panel.getByRole('checkbox', { name: 'docs/a.typ', exact: true })).toBeChecked()
  await expect(gone).not.toBeChecked()
})

test('committing one of two changed files leaves the other uncommitted', async ({ startSession, server }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { repo } = alice.session
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  await alice.typeAtEndOf(1, ' from Alice')
  await bob.typeAtEndOf(1, ' from Bob')
  await expectText([alice], 'main.typ', 'Main from Alice')
  await expectText([bob], 'other.typ', 'Other from Bob')
  await expect(alice.page.getByRole('button', { name: 'Commit 2' })).toBeVisible()

  await alice.commit('Change main', 'main.typ')
  expect(server.read(repo, 'main.typ')).toBe('Main from Alice')
  expect(server.read(repo, 'other.typ')).toBe('Other')
  expect(server.newestMessage(repo)).toMatch(/^Change main\n/)
  await expectText([bob], 'other.typ', 'Other from Bob')

  await expect(bob.page.getByRole('button', { name: 'Commit 1' })).toBeVisible()
  await bob.commit('Change other')
  expect(server.read(repo, 'main.typ')).toBe('Main from Alice')
  expect(server.read(repo, 'other.typ')).toBe('Other from Bob')
})

test('a workspace is read only until Edit, and pressing it together starts one session', async ({ startSession, server }) => {
  const people = await startSession({ 'main.typ': 'Main' }, 'Alice', 'Bob')
  const [alice, bob] = people
  await alice.discardSession()
  for (const { page, session } of people) {
    await page.goto(session.page('main.typ'))
    await page.locator('.cm-content').click()
    await page.keyboard.type('Ignored')
    await expect(page.getByText('Press Edit to make changes')).toBeVisible()
  }
  expect(await alice.sessionIds()).toEqual([])

  await Promise.all(people.map(({ page }) => page.getByRole('button', { name: 'Edit', exact: true }).click()))
  for (const { page } of people) await expect(page.getByRole('button', { name: /^Commit/ })).toBeVisible()
  expect(await alice.sessionIds()).toHaveLength(1)

  await alice.typeAtEndOf(1, ' together')
  await expect.poll(() => bob.text()).toBe('Main together')
  await bob.commit('Edit together')
  expect(server.read(alice.session.repo, 'main.typ')).toBe('Main together')
})

test('the bottom bar has a star after the branch while there are uncommitted edits', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main' }, 'Alice', 'Bob')
  const branch = (person: typeof alice) => person.page.getByRole('button', { name: /, history$/ })
  await alice.open('main.typ')
  await bob.open('main.typ')
  await expect(branch(alice)).toHaveText('main')
  await alice.typeAtEndOf(1, ' changed')
  for (const person of [alice, bob]) await expect(branch(person)).toHaveText('main*')
  await alice.commit('Change main')
  for (const person of [alice, bob]) await expect(branch(person)).toHaveText('main')
})

test("a file's menu duplicates, downloads, copies its path and shows its history", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro' }, 'Alice')
  const { page } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await alice.open('drafts/intro.typ')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => files.getByRole('row', { name, exact: true })
  const openMenu = (name: string) => row(name).click({ button: 'right' })
  const choose = async (name: string, action: string) => {
    await openMenu(name)
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }

  await openMenu('intro.typ')
  await expect(page.getByRole('menuitem')).toHaveText([/^Rename/, 'Duplicate', 'Move', 'Copy path', 'Download', 'File history', 'New file', 'Upload files', /^Delete/])
  await page.keyboard.press('Escape')

  // Both take what was typed a moment ago, before it is autosaved.
  await alice.typeAtEndOf(1, ' typed')
  await choose('intro.typ', 'Duplicate')
  await expect(page).toHaveURL(/intro-copy\.typ/)
  await expect(page.locator('.cm-content')).toHaveText('Intro typed')
  await alice.typeAtEndOf(1, ' more')
  const download = page.waitForEvent('download')
  await choose('intro-copy.typ', 'Download')
  expect((await download).suggestedFilename()).toBe('intro-copy.typ')
  expect(readFileSync(await (await download).path(), 'utf8')).toBe('Intro typed more')
  await choose('intro.typ', 'Duplicate')
  await expect(page).toHaveURL(/intro-copy-2\.typ/)

  await choose('intro.typ', 'Copy path')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('drafts/intro.typ')

  await row('intro-copy.typ').click()
  await row('intro-copy.typ').focus()
  await page.keyboard.press('F2')
  await page.getByLabel('New name').fill('renamed.typ')
  await page.keyboard.press('Enter')
  await row('renamed.typ').focus()
  await page.keyboard.press('Delete')
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(row('renamed.typ')).toHaveCount(0)

  await choose('drafts', 'Folder history')
  const history = page.getByRole('dialog', { name: 'History' })
  await expect(history.getByTitle('drafts', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await choose('intro.typ', 'File history')
  await expect(history.getByTitle('drafts/intro.typ', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  // Without a session, only what changes nothing.
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Stop editing' }).click()
  await openMenu('intro.typ')
  await expect(page.getByRole('menuitem')).toHaveText(['Copy path', 'Download', 'File history'])
})

test('arriving without a file opens the one in the preview, and closing it leaves none open', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes.typ': 'Notes' }, 'Alice')
  const { page } = alice
  const tab = (name: string) => page.getByRole('tab', { name })
  await page.goto(alice.session.link())
  await expect(page.locator('.cm-content')).toHaveText('Main')
  await expect(tab('main.typ')).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('button', { name: 'Close main.typ' }).click()
  await expect(page.getByText('No file open')).toBeVisible()
  await expect(alice.preview).toContainText('Main', { timeout: 60_000 })
  await expect(page.getByText('No file open')).toBeVisible()

  // A file the preview is kept on comes first.
  await alice.open('notes.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await page.goto(alice.session.link())
  await expect(page.locator('.cm-content')).toHaveText('Notes')
})

test('a line shows under the title of the files while they are scrolled', async ({ startSession }) => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`part-${i + 10}.typ`, 'Part']))
  const [alice] = await startSession({ 'main.typ': 'Main', ...files }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const header = page.getByRole('radiogroup', { name: 'Sidebar' }).locator('../..')
  const tree = page.getByRole('treegrid', { name: 'Files' })
  await expect(tree.getByRole('row', { name: 'part-10.typ' })).toBeVisible()
  await expect(header).toHaveCSS('box-shadow', 'none')
  await tree.hover()
  await page.mouse.wheel(0, 45)
  await expect(header).not.toHaveCSS('box-shadow', 'none')
  await page.mouse.wheel(0, -100)
  await expect(header).toHaveCSS('box-shadow', 'none')
})

test('a right click elsewhere moves the open menu there', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('drafts/intro.typ')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const menu = page.getByRole('menu', { name: 'File actions' })
  // By position: a menu that is open hides the rows from assistive technology.
  const spotIn = async (name: string, left: number) => {
    const box = (await files.getByRole('row', { name, exact: true }).boundingBox())!
    return { x: box.x + left, y: box.y + box.height / 2 }
  }
  // Each is further left, as the open menu covers what is below and to the right.
  const spots = [await spotIn('drafts', 60), await spotIn('other.typ', 40), await spotIn('drafts', 20)]

  for (const [i, { x, y }] of spots.entries()) {
    await page.mouse.click(x, y, { button: 'right' })
    await expect(menu).toHaveCount(1)
    await expect(menu.getByRole('menuitem', { name: 'Folder history' })).toHaveCount(i === 1 ? 0 : 1)
    await expect.poll(async () => Math.abs((await menu.boundingBox())!.y - y)).toBeLessThan(12)
  }
  // It has the keyboard, and a plain click still only closes it.
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeFocused()
  const { x, y } = await spotIn('other.typ', 10)
  await page.mouse.click(x, y)
  await expect(menu).toHaveCount(0)
  await expect(page).toHaveURL(/intro\.typ/)

  await page.mouse.click(x, y, { button: 'right' })
  await menu.getByRole('menuitem', { name: 'Rename' }).click()
  await expect(page.getByLabel('New name')).toHaveValue('other.typ')
})

test('a copy or download has what was just typed, also when that is slow to arrive', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  // Typing reaches the server a second late; requests don't.
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => void setTimeout(() => server.send(message), 1000))
  })
  await page.reload()
  await alice.open('main.typ')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const row = files.getByRole('row', { name: 'main.typ', exact: true })
  const editor = page.locator('.cm-content')
  const type = async (text: string) => {
    await editor.click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.type(text)
  }

  await type('Typed. ')
  await row.click({ button: 'right' })
  const download = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'Download' }).click()
  expect(readFileSync(await (await download).path(), 'utf8')).toBe('Typed. Main')

  await type('Again. ')
  await files.getByRole('row', { name: 'other.typ', exact: true }).click()
  await expect(editor).toHaveText('Other')
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  await expect(page).toHaveURL(/main-copy\.typ/)
  await expect(editor).toHaveText('Again. Typed. Main')
})
