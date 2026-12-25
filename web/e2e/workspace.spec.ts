/** The workspace screen: its files, its palette and what the preview shows. */
import { readFileSync } from 'node:fs'
import type { Locator } from '@playwright/test'

import { picture, png } from './support/documents.ts'
import { expect, expectText, LOADING, test, tick } from './support/fixtures.ts'

test('files and whole folders can be moved', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro', 'drafts/end.typ': 'End' }, 'Alice')
  await alice.open('drafts/intro.typ')
  const keep = alice.page.getByRole('button', { name: 'Keep previewing this file' })
  await keep.click()
  await alice.chooseForFile('drafts', 'Rename')
  await alice.page.getByLabel('New name').fill('chapters')
  await alice.page.keyboard.press('Enter')
  await expect(alice.page).toHaveURL(new RegExp(`${alice.session.workspacePage}/chapters/intro\\.typ$`))

  // The pinned preview follows too.
  await alice.open('main.typ')
  await expect(keep).toHaveAttribute('aria-pressed', 'true')
  await expect(alice.preview.getByText('Intro')).toBeAttached(LOADING)

  await alice.chooseForFile('end.typ', 'Move')
  await alice.page.getByLabel('New path').fill('end.typ')
  await alice.page.keyboard.press('Enter')
  // Reading it before it has moved fails rather than giving another text.
  await expect.poll(() => alice.savedText('end.typ')).toBe('End')
  expect(await alice.savedText('chapters/intro.typ')).toBe('Intro')

  // Until the move is committed, the branch still has the file under its old name.
  await alice.chooseFromMore('Stop editing')
  await expect(alice.fileRow('drafts')).toBeVisible()
  await expect(alice.preview.getByText('Intro')).toBeAttached(LOADING)
})

test('the pinned preview follows a renamed folder whose files show their new names first', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro' }, 'Alice')
  const { page } = alice
  await alice.open('drafts/intro.typ')
  const keep = page.getByRole('button', { name: 'Keep previewing this file' })
  await keep.click()
  await alice.fileRow('main.typ').click()
  await expect(alice.content).toHaveText('Main')
  // Files that were open on this page are followed anyway.
  await page.reload()
  await expect(alice.preview.getByText('Intro')).toBeAttached(LOADING)
  await page.route('**/rename', async (route) => {
    const response = await route.fetch()
    await expect(alice.fileRow('chapters')).toBeVisible()
    await route.fulfill({ response })
  })
  await alice.chooseForFile('drafts', 'Rename')
  await page.getByLabel('New name').fill('chapters')
  await page.keyboard.press('Enter')
  await expect(alice.fileRow('chapters')).toBeVisible()
  await expect(keep).toHaveAttribute('aria-pressed', 'true')
  await expect(alice.preview.getByText('Intro')).toBeAttached(LOADING)
})

test('folders start closed, except those of the open file, and stay as they were left', async ({ startSession }) => {
  const [alice] = await startSession(
    { 'main.typ': 'Main', 'drafts/intro.typ': 'Intro', 'rooms/north/desk.typ': 'Desk', 'rooms/plan.typ': 'Plan', 'teams/list.typ': 'List' },
    'Alice',
  )
  const { page } = alice
  await alice.open('main.typ')
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })
  const isOpen = (name: string, open: boolean) => expect(row(name)).toHaveAttribute('aria-expanded', String(open))
  for (const folder of ['drafts', 'rooms', 'teams']) await isOpen(folder, false)

  await alice.switchTo('rooms/north/desk.typ')
  await expect(row('desk.typ')).toBeVisible()
  await isOpen('drafts', false)

  // The open file's folder can be closed too.
  await row('north').click()
  await isOpen('north', false)
  await row('drafts').click()
  await isOpen('drafts', true)

  await alice.open('main.typ')
  await isOpen('drafts', true)
  await isOpen('rooms', true)
  await isOpen('north', false)
  await isOpen('teams', false)

  // A renamed folder stays open.
  await row('drafts').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.getByLabel('New name').fill('chapters')
  await page.keyboard.press('Enter')
  await expect(row('intro.typ')).toBeVisible()
  await isOpen('chapters', true)
})

test('the folders of changed files start open', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro' }, 'Alice')
  await alice.open('main.typ')
  await alice.replace('drafts/intro.typ', 'New')
  const panel = await alice.openChanges()
  const row = (name: string) => panel.getByRole('row', { name, exact: true })
  await expect(row('intro.typ')).toBeVisible()
  await row('drafts').click()
  await expect(row('intro.typ')).toBeHidden()
})

test("the open file's folder stays closed after the files were hidden", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro' }, 'Alice')
  await alice.open('drafts/intro.typ')
  const folder = alice.fileRow('drafts')
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await folder.click()
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await alice.page.getByRole('button', { name: 'Hide files' }).click()
  await expect(folder).toBeHidden()
  await alice.page.getByRole('button', { name: 'Show files' }).click()
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
})

test('two tabs on a workspace both have their open folders remembered', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro', 'rooms/plan.typ': 'Plan', 'teams/list.typ': 'List' }, 'Alice')
  const first = alice.page
  await alice.open('main.typ')
  const second = await first.context().newPage()
  await second.goto(first.url())
  const row = (page: typeof first, name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })
  await row(first, 'teams').click()
  await expect(row(first, 'teams')).toHaveAttribute('aria-expanded', 'true')
  await row(second, 'drafts').click()
  await expect(row(second, 'drafts')).toHaveAttribute('aria-expanded', 'true')
  await row(first, 'teams').click()
  await row(first, 'rooms').click()
  await expect(row(first, 'rooms')).toHaveAttribute('aria-expanded', 'true')

  await first.reload()
  await expect(row(first, 'drafts')).toHaveAttribute('aria-expanded', 'true')
  await expect(row(first, 'rooms')).toHaveAttribute('aria-expanded', 'true')
  await expect(row(first, 'teams')).toHaveAttribute('aria-expanded', 'false')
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
  const name = bob.page.locator('.cm-colleagueName')
  await expect(name).toHaveText('Alice')
  const top = (await bob.page.locator('.cm-scroller').boundingBox())!.y
  expect((await name.boundingBox())!.y).toBeGreaterThanOrEqual(top)
})

test('committing starts with a drafted description, and keeps what you type instead', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  const drafted: string[] = []
  let answer = () => {}
  let held = Promise.resolve()
  await page.route('**/draft', async (route) => {
    const { paths } = route.request().postDataJSON() as { paths: string[] }
    const text = `Draft for ${paths.join(' and ')}`
    await held
    await route.fulfill({ json: { text } }).then(() => drafted.push(text), () => {})
  })
  for (const path of ['main.typ', 'other.typ']) {
    await alice.open(path)
    await alice.typeAtEndOf(1, ' more')
    await expect.poll(() => alice.savedText(path)).toMatch(/ more$/)
  }

  // It is ready before the changes are opened.
  await expect.poll(() => drafted).toContain('Draft for main.typ and other.typ')
  const panel = await alice.openChanges()
  const field = panel.getByLabel('What changed')
  await expect(field).toHaveValue('Draft for main.typ and other.typ')

  // Someone else's later change to a chosen file is drafted too.
  const before = drafted.length
  await bob.open('main.typ')
  await bob.typeAtEndOf(1, ' again')
  await expect.poll(() => drafted.length).toBeGreaterThan(before)
  await expect(field).toHaveValue(/^Draft /)

  // Another choice of files gets its own draft, and committing never waits for it.
  // Until then the last one for that choice shows, if there was one.
  held = new Promise((resolve) => (answer = resolve))
  await tick(panel, 'other.typ')
  await expect(field).toHaveValue(/^(Draft for main\.typ)?$/)
  await expect(panel.getByRole('button', { name: 'Commit 1 file to main' })).toBeEnabled()

  await field.fill('Mine')
  answer()
  await tick(panel, 'other.typ')
  await page.waitForTimeout(500)
  await expect(field).toHaveValue('Mine')

  // Closing the list keeps it.
  await page.keyboard.press('Escape')
  await expect(field).toBeHidden()
  await alice.openChanges()
  await expect(field).toHaveValue('Mine')
})

test('the drafted description follows a file that is no longer a move', async ({ startSession }) => {
  const [alice] = await startSession({ 'intro.typ': 'Intro', 'other.typ': 'Other' }, 'Alice')
  let drafts = 0
  await alice.page.route('**/draft', (route) => route.fulfill({ json: { text: `Draft ${++drafts}` } }))
  await alice.open('other.typ')
  await alice.rename('intro.typ', 'moved.typ')
  await expect.poll(() => drafts).toBe(1)
  await alice.replace('intro.typ', 'Intro')
  await expect.poll(() => drafts).toBe(2)
})

test('an address opens the list of changes, with and without a file', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' more')
  await expect.poll(() => alice.savedText('main.typ')).toMatch(/ more$/)

  const panel = page.getByRole('dialog', { name: 'Changes', exact: true })
  for (const address of [alice.session.page('main.typ'), alice.session.workspacePage]) {
    await page.goto(`${address}?committing=true`)
    await expect(panel.getByRole('button', { name: 'Commit 1 file to main' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    expect(page.url()).not.toContain('committing')
  }
})

test('Escape while composing text leaves the list of changes open', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' more')
  await page.getByRole('button', { name: '1 uncommitted change' }).click()
  const panel = page.getByRole('dialog', { name: 'Changes', exact: true })
  const description = panel.getByRole('textbox')
  await description.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
  await expect(panel).toBeVisible()
  await description.press('Escape')
  await expect(panel).toBeHidden()
})

test('typing goes on during a slow commit, which then says what is left', async ({ startSession, server }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main' }, 'Alice', 'Bob')
  await alice.open('main.typ')
  await bob.open('main.typ')
  await alice.typeAtEndOf(1, ' first')
  await expect.poll(() => bob.text()).toBe('Main first')

  server.holdPushes(alice.session.repo)
  const panel = await alice.openChanges()
  const asked = alice.page.waitForRequest((request) => request.url().endsWith('/commit'))
  const pushed = alice.page.waitForResponse((response) => response.url().endsWith('/commit'))
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await asked
  await bob.typeAtEndOf(1, ' second')
  await expect.poll(() => alice.text(), { timeout: 2000 }).toBe('Main first second')
  expect(server.read(alice.session.repo, 'main.typ')).toBe('Main')

  await pushed
  await expect(alice.page.getByText('1 file. 1 file still to commit.')).toBeVisible()
  expect(server.read(alice.session.repo, 'main.typ')).toBe('Main first')

  server.acceptPushes(alice.session.repo)
  const rest = await alice.openChanges()
  await rest.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(alice.page.getByText("You're done: everything here is on main.")).toBeVisible()
  expect(server.read(alice.session.repo, 'main.typ')).toBe('Main first second')
})

test('Ctrl+Enter while composing text does not commit', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page, session } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' more')
  const panel = await alice.openChanges()
  const description = panel.getByLabel('What changed')
  await description.fill('Half')
  await description.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, metaKey: true, isComposing: true })
  await description.fill('Whole')
  await description.press('ControlOrMeta+Enter')
  await expect(page.getByText('Committed to main')).toBeVisible()
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  expect(entries[0].summary).toBe('Whole')
})

test('a button shrinks while it is clicked, not while what it opened is open', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' more')
  for (const [name, opens] of [['1 uncommitted change', 'dialog'], ['More', 'menu']] as const) {
    // Everything outside what is open is hidden from screen readers.
    const button = page.getByRole('button', { name, exact: true, includeHidden: true })
    await button.hover()
    await page.mouse.down()
    // A menu is open as soon as the button is down.
    if (opens === 'dialog') await expect(button).toHaveCSS('scale', '0.97')
    await page.mouse.up()
    await expect(page.getByRole(opens)).toBeVisible()
    await expect(button).toHaveCSS('scale', 'none')
    await expect(button).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Escape')
    await expect(page.getByRole(opens)).toBeHidden()
  }
})

test("an admin turns drafted descriptions off in the workspace's settings", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.route('**/draft', (route) => route.fulfill({ json: { text: 'Drafted' } }))
  await alice.typeAtEndOf(1, ' more')
  const field = (await alice.openChanges()).getByLabel('What changed')
  await expect(field).toHaveValue('Drafted')
  await page.keyboard.press('Escape')
  await expect(field).toBeHidden()

  const openSettings = async () => {
    await alice.chooseFromMore('Workspace settings…')
    return page.getByRole('dialog', { name: 'Workspace settings' }).getByRole('switch', { name: 'Draft commit descriptions' })
  }
  const drafts = await openSettings()
  await expect(drafts).toBeChecked()
  // Reloading before it is saved would stop the request.
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH')
  await drafts.click({ force: true })
  await expect(drafts).not.toBeChecked()
  expect((await saved).ok()).toBe(true)
  // Saving doesn't take the focus away, so the keyboard still closes the window.
  await expect(drafts).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(drafts).toBeHidden()
  // What was drafted before goes too.
  await alice.openChanges()
  await expect(field).toHaveValue('')
  await page.keyboard.press('Escape')

  await page.reload()
  await expect(await openSettings()).not.toBeChecked()
})

test('you see who else is here, and which file each has open', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  const here = alice.page.getByRole('group', { name: 'People here' })
  await expect(alice.fileRow('main.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await expect(alice.fileRow('main.typ').getByRole('img', { name: 'Alice' })).toHaveCount(0)
  await expect(here.getByRole('img', { name: 'Bob' }).first()).toBeVisible()

  await bob.fileRow('other.typ').click()
  await expect(alice.fileRow('other.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await expect(alice.fileRow('main.typ').getByRole('img', { name: 'Bob' })).toHaveCount(0)

  // With only the preview shown, it's the file in the preview.
  await bob.page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await bob.fileRow('main.typ').click()
  await expect(alice.fileRow('main.typ').getByRole('img', { name: 'Bob' })).toBeVisible()
  await bob.page.getByRole('button', { name: 'Show only the preview' }).click()
  await expect(alice.fileRow('other.typ').getByRole('img', { name: 'Bob' })).toBeVisible()

  await bob.page.close()
  await expect(alice.fileRow('other.typ').getByRole('img', { name: 'Bob' })).toHaveCount(0)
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

test('the list of changes fits in a narrow window', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await expect(page.getByRole('button', { name: '1 uncommitted change' })).toBeVisible()
  await page.setViewportSize({ width: 320, height: 600 })
  const panel = await alice.openChanges()
  await expect(panel).toBeInViewport({ ratio: 1 })
  await tick(panel, 'main.typ')
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).not.toBeChecked()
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
  await expect(alice.content).toContainText('Other')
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
  await expect(page).toHaveURL(`/bmt/${name}/main.typ`)
  const location = page.getByRole('navigation', { name: 'Location' })
  await expect(location).toHaveText(`bmt/${name}`)
  await expect(page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' })).toBeVisible()

  // Reloading asks the server for an address with a dot in it.
  await page.reload()
  await expect(page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' })).toBeVisible()

  // Another capitalization is the same workspace, still being edited.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeHidden()
  await page.goto(`/BMT/${name.toLowerCase()}/main.typ`)
  await expect(page).toHaveURL(`/bmt/${name}/main.typ`)
  await expect(page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeHidden()
  await location.getByRole('link', { name: 'bmt', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible()
})

test('links from before addresses had the repository and the file in them still work', async ({ startSession }) => {
  const file = 'chapters/50% #1?.typ'
  const [alice] = await startSession({ 'main.typ': 'Main', [file]: 'Odd' }, 'Alice')
  const { page, session } = alice
  const old = `/w/${session.workspace}`
  await page.goto(`${old}?file=${encodeURIComponent(file)}`)
  await expect(page).toHaveURL(session.page(file))
  await expect(page.locator('.cm-content')).toContainText('Odd')
  await page.reload()
  await expect(page.locator('.cm-content')).toContainText('Odd')

  await page.goto(`${old}?file=main.typ&changes=all`)
  await expect(page).toHaveURL(`${session.workspacePage}?changes`)

  // Without a file, the tab that was open last.
  await page.goto(old)
  await expect(page).toHaveURL(`${session.workspacePage}?changes`)
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await page.goto(`${old}/history?path=main.typ&entry=${entries[0].id}`)
  await expect(page).toHaveURL(`${session.workspacePage}?changes&commit=${entries[0].id}`)
  await page.goto(`${old}/history/${entries[0].id}?file=main.typ`)
  await expect(page).toHaveURL(`${session.page('main.typ')}?commit=${entries[0].id}`)
  await expect(page.getByText('Main', { exact: true }).first()).toBeVisible()
})

test('links to the old history screen open the same history', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'chapters/rooms.typ': 'Rooms' }, 'Alice')
  const { page, session } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' changed')
  await alice.commit('Change the main file')
  const old = `/w/${session.workspace}/history`
  const list = page.getByRole('dialog', { name: 'History' })
  const change = list.getByRole('row', { name: /Change the main file/ })

  await page.goto(`${old}?path=main.typ`)
  await expect(change).toBeVisible()
  await expect(list.getByRole('button', { name: 'Show every commit' })).toBeVisible()
  await expect(page).toHaveURL(session.page('main.typ'))

  await page.goto(`${old}?folder=chapters`)
  await expect(list.getByText('chapters', { exact: true })).toBeVisible()
  await expect(list.getByRole('row').first()).toBeVisible()
  await expect(change).toBeHidden()

  await page.goto(old)
  await expect(change).toBeVisible()
  await expect(list.getByText('chapters', { exact: true })).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await page.reload()
  await expect(page.locator('.cm-content')).toContainText('Main changed')
  await expect(list).toBeHidden()
})

test('the sidebar counts the changed lines of each file, and opens them all in one tab', async ({ startSession }) => {
  const long = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n')
  const [alice, bob] = await startSession({ 'main.typ': long, 'old.typ': 'One\nTwo', 'dir/moved.typ': 'Same', 'bytes.bin': 'Text' }, 'Alice', 'Bob')
  const { page, session } = alice
  const { api } = session
  await alice.open('main.typ')
  await alice.typeAtEndOf(2, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toContain('Line 2 edited')
  const { request } = page.context()
  expect((await request.delete(`${api}/files/old.typ`)).ok()).toBe(true)
  expect((await request.put(`${api}/files/new.typ`, { data: 'A\nB\nC\n' })).ok()).toBe(true)
  expect((await request.put(`${api}/files/data.bin`, { data: Buffer.from([0xff, 0xfe, 0x00]) })).ok()).toBe(true)
  expect((await request.put(`${api}/files/bytes.bin`, { data: Buffer.from([0xff, 0xfe, 0x01]) })).ok()).toBe(true)
  expect((await request.post(`${api}/rename`, { data: { from: 'dir/moved.typ', to: 'moved.typ' } })).ok()).toBe(true)

  const panel = await alice.openChanges()
  const file = (name: string) => panel.getByRole('row', { name, exact: true })
  const counts = (name: string) => file(name).getByRole('img', { name: /added, \d+ removed/ })
  await expect(panel.getByLabel('What changed')).toBeFocused()
  await expect(counts('main.typ')).toHaveAccessibleName('1 added, 1 removed')
  await expect(counts('old.typ')).toHaveAccessibleName('0 added, 2 removed')
  await expect(counts('new.typ')).toHaveAccessibleName('3 added, 0 removed')
  await expect(counts('moved.typ')).toBeHidden()
  // Counts say enough of a file whose lines changed.
  await expect(file('main.typ').getByRole('img', { name: 'changed', exact: true })).toBeHidden()
  await expect(file('bytes.bin').getByRole('img', { name: 'changed', exact: true })).toBeVisible()
  await expect(file('old.typ').getByRole('img', { name: 'deleted', exact: true })).toBeVisible()
  await expect(file('new.typ').getByRole('img', { name: 'added', exact: true })).toBeVisible()
  await expect(file('moved.typ').getByRole('img', { name: 'moved from dir/moved.typ' })).toBeVisible()
  await expect(counts('data.bin')).toBeHidden()

  // All of them open in one tab, at the file that was clicked, and it stays ticked.
  const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
  await file('main.typ').click()
  await expect(buffer).toContainText('Line 2 edited')
  await expect(buffer).toContainText('15 unchanged lines')
  await expect(buffer).toContainText('Moved without other changes.')
  await expect(buffer).toContainText("This isn't a text file")
  await expect(buffer.getByText('Two')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Edit file old.typ' })).toBeHidden()
  await expect(panel).toBeHidden()

  await page.setViewportSize({ width: 1400, height: 380 })
  await alice.openChanges()
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeChecked()
  await file('old.typ').click()
  await expect(buffer.getByText('Two')).toBeInViewport()
  await alice.openChanges()
  await file('data.bin').click()
  await expect(buffer.getByText("This isn't a text file").last()).toBeInViewport()
  await expect(buffer.getByText('Two')).not.toBeInViewport()
  await page.setViewportSize({ width: 1400, height: 850 })

  // They follow what others type meanwhile.
  await bob.open('main.typ')
  await bob.typeAtEndOf(3, ' by Bob')
  await expect(buffer).toContainText('Line 3 by Bob')
  await alice.openChanges()
  await expect(counts('main.typ')).toHaveAccessibleName('2 added, 2 removed')
  await page.keyboard.press('Escape')

  await page.getByRole('link', { name: 'Edit file main.typ' }).click()
  await expect(buffer).toBeHidden()
  await expect(page.locator('.cm-content')).toContainText('Line 2 edited')

  // With nothing left to commit, the button goes too.
  await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 6 files to main' }).click()
  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: /uncommitted changes?$/i })).toBeHidden()
})

test('what was unfolded in the changes stays so while others edit, and nothing new is hidden', async ({ startSession }) => {
  const lines = Array.from({ length: 40 }, (_, i) => `Row ${i + 1}.`)
  const [alice] = await startSession({ 'a.typ': 'Alpha', 'b.typ': lines.join('\r\n'), 'c.typ': 'Gamma old' }, 'Alice')
  const { page, session } = alice
  const save = async (path: string, data: string) =>
    expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
  lines[1] = 'Row 2 edited.'
  await save('b.typ', lines.join('\r\n'))
  await save('c.typ', 'Gamma new')
  await alice.open('c.typ')
  await page.setViewportSize({ width: 1400, height: 400 })
  await (await alice.openChanges()).getByRole('row', { name: 'b.typ', exact: true }).click()
  const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
  await expect(buffer.getByText('35 unchanged lines')).toBeVisible()
  await expect(page.locator('.cm-line.cm-diff-added', { hasText: 'Gamma new' })).toBeVisible()

  await save('b.typ', lines.filter((line) => line !== 'Row 20.').join('\r\n'))
  await expect(page.locator('.cm-line.cm-diff-removed', { hasText: 'Row 20.' })).toBeVisible()

  await buffer.getByText('17 unchanged lines').click()
  await expect(buffer.getByText('Row 30.')).toBeAttached()
  await save('a.typ', 'Alpha edited')
  await expect(page.getByRole('button', { name: '3 uncommitted changes' })).toBeVisible()
  await buffer.getByText('Row 40.').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('Row 23.')
  await page.keyboard.press('Shift+Enter')
  const match = page.locator('.cm-searchMatch-selected')
  await expect(match).toHaveText('Row 23.')
  const header = await page.getByRole('link', { name: 'Edit file b.typ' }).boundingBox()
  expect((await match.boundingBox())!.y).toBeGreaterThan(header!.y + header!.height)
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Escape')
  await page.keyboard.press('ControlOrMeta+Home')
  await expect(buffer).toContainText('Alpha edited')
  await expect(buffer.getByText('17 unchanged lines')).toHaveCount(0)
})

for (const keys of ['normal', 'vim']) {
  test(`the cursor, selection and search run through every changed file, with ${keys} keys`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'Alpha old', 'b.typ': 'Beta old' }, 'Alice')
    const { page, session } = alice
    const { request } = page.context()
    for (const [path, data] of [['a.typ', 'Alpha new'], ['b.typ', 'Beta new']]) {
      expect((await request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
    }
    if (keys === 'vim') await alice.useVim()
    await alice.open('a.typ')
    await (await alice.openChanges()).getByRole('row', { name: 'a.typ', exact: true }).click()
    const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
    await expect(buffer).toContainText('Beta new')
    const line = page.locator('.cm-activeLine')

    await buffer.getByText('Alpha old').click()
    if (keys === 'vim') {
      await page.keyboard.type('G')
      await expect(line).toHaveText('Beta new')
      await page.keyboard.type('gg/Beta old')
      await page.keyboard.press('Enter')
      await expect(line).toHaveText('Beta old')
      await page.keyboard.press('Control+o')
      await expect(line).toHaveText('Alpha old')
      await page.keyboard.press('Control+i')
      await expect(line).toHaveText('Beta old')
      await page.keyboard.type('ix')
    } else {
      await page.keyboard.press('ControlOrMeta+a')
      const selected = () => page.evaluate(() => getSelection()?.toString().split('\n'))
      await expect.poll(selected).toEqual(expect.arrayContaining(['Alpha old', 'Alpha new', 'Beta old', 'Beta new']))
      await page.keyboard.press('ControlOrMeta+f')
      await page.keyboard.type('Beta old')
      await page.keyboard.press('Enter')
      await expect(page.locator('.cm-searchMatch-selected')).toHaveText('Beta old')
      await page.keyboard.press('Escape')
      await page.keyboard.type('x')
    }
    await expect(page.getByText("Removed lines can't be changed")).toBeVisible()
    await expect(buffer).toContainText('Beta old')
    expect(await alice.savedText('b.typ')).toBe('Beta new')
  })
}

test('a long description in a short window leaves the files and the commit button in reach', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page, session: { api } } = alice
  expect((await page.context().request.put(`${api}/files/main.typ`, { data: 'Main new' })).ok()).toBe(true)
  await alice.open('main.typ')
  await page.setViewportSize({ width: 1000, height: 300 })
  const panel = await alice.openChanges()
  await panel.getByLabel('What changed').fill(Array.from({ length: 40 }, (_, i) => `Line ${i}`).join('\n'))
  const button = panel.getByRole('button', { name: 'Commit 1 file to main' })
  await button.scrollIntoViewIfNeeded()
  await expect(button).toBeInViewport({ ratio: 1 })
  await panel.getByRole('row', { name: 'main.typ', exact: true }).scrollIntoViewIfNeeded()
  await expect(panel.getByRole('row', { name: 'main.typ', exact: true })).toBeInViewport({ ratio: 1 })
  await button.click()
  await expect(panel).toHaveCount(0)
})

test('the cursor stays in its line of the changes while its file changes', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'Alpha', 'b.typ': 'One\nTwo\nThree' }, 'Alice')
  const { page, session: { api } } = alice
  const put = async (path: string, data: string) => expect((await page.context().request.put(`${api}/files/${path}`, { data })).ok()).toBe(true)
  await put('a.typ', 'Alpha new')
  await put('b.typ', 'One\nTwo new\nThree')
  await alice.open('a.typ')
  await page.goto(`${alice.session.page('a.typ')}?changes=b.typ`)
  await page.locator('.cm-line', { hasText: 'Two new' }).click()
  await put('b.typ', 'One\nTwo new\nThree more')
  await expect(page.locator('.cm-line', { hasText: 'Three more' })).toBeVisible()
  const current = () => page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest('.cm-line')?.textContent)
  expect(await current()).toBe('Two new')

  // At the very start of a file, with a line more at the end of the one above.
  await page.locator('.cm-line', { hasText: 'One' }).click()
  await page.keyboard.press('Home')
  await put('a.typ', 'Alpha new\nLast')
  await expect(page.locator('.cm-line', { hasText: 'Last' })).toBeVisible()
  expect(await current()).toBe('One')

  // A selection up to there doesn't take in lines added after it.
  await page.locator('.cm-line', { hasText: 'Alpha new' }).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  const selected = () => page.evaluate(() => getSelection()?.toString())
  const before = await selected()
  await put('a.typ', 'Alpha new\nLast\nLater')
  await expect(page.locator('.cm-line', { hasText: 'Later' })).toBeVisible()
  expect(before).toContain('Last')
  expect(await selected()).not.toContain('Later')

  // Nor does one whose lines were all replaced take in the new ones.
  await put('a.typ', 'Alpha new\nLast\nLater\nEnd')
  await expect(page.locator('.cm-line', { hasText: 'End' })).toBeVisible()
  await page.locator('.cm-line', { hasText: 'Last' }).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  expect(await selected()).toContain('Last')
  await put('a.typ', 'Red\nGreen\nBlue\nEnd')
  await expect(page.locator('.cm-line', { hasText: 'Green' })).toBeVisible()
  expect(await selected()).toBe('')
})

test('finding text at the end of folded lines shows it', async ({ startSession }) => {
  const rest = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join('\n')
  const [alice] = await startSession({ 'main.typ': `Old\n${rest}\nAppendix` }, 'Alice')
  const { page, session: { api } } = alice
  expect((await page.context().request.put(`${api}/files/main.typ`, { data: `New\n${rest}\nAppendix` })).ok()).toBe(true)
  await alice.open('main.typ')
  await page.goto(`${alice.session.page('main.typ')}?changes=main.typ`)
  await expect(page.getByRole('button', { name: 'unchanged lines' })).toBeVisible()
  await page.locator('.cm-line', { hasText: 'New' }).click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('Appendix')
  await page.keyboard.press('Enter')
  await expect(page.locator('.cm-searchMatch-selected')).toHaveText('Appendix')
})

test('a copy of a changed file shows all its lines and leaves the folds of the other alone', async ({ startSession }) => {
  const rows = Array.from({ length: 20 }, (_, i) => `Row ${i}`)
  const [alice] = await startSession({ 'b.typ': rows.join('\n') }, 'Alice')
  const { page, session: { api } } = alice
  const put = async (path: string, data: string) => expect((await page.context().request.put(`${api}/files/${path}`, { data })).ok()).toBe(true)
  const text = ['Title', ...rows].join('\n')
  await put('b.typ', text)
  await alice.open('b.typ')
  await page.goto(`${alice.session.page('b.typ')}?changes=b.typ`)
  const fold = page.getByRole('button', { name: 'unchanged lines' })
  await expect(fold).toBeVisible()
  const words = await fold.textContent()
  await put('a.typ', text)
  await expect(page.getByRole('link', { name: 'Edit file a.typ' })).toBeVisible()
  await expect(page.locator('.cm-line.cm-diff-added')).toHaveCount(22)
  await expect(fold).toHaveText([words!])
})

test('replacing every row of a big new file does not freeze the changes', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page, session: { api } } = alice
  const rows = (name: string) => Array.from({ length: 10_000 }, (_, i) => `${name} ${i}`).join('\n')
  const put = async (data: string) => expect((await page.context().request.put(`${api}/files/data.csv`, { data })).ok()).toBe(true)
  await put(rows('old'))
  await alice.open('main.typ')
  await page.goto(`${alice.session.page('main.typ')}?changes=data.csv`)
  await expect(page.locator('.cm-line').getByText('old 0', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    const w = window as unknown as { longest: number }
    w.longest = 0
    let last = performance.now()
    setInterval(() => {
      w.longest = Math.max(w.longest, performance.now() - last)
      last = performance.now()
    }, 20)
  })
  await put(rows('new'))
  await expect(page.locator('.cm-line').getByText('new 0', { exact: true })).toBeVisible({ timeout: 30_000 })
  expect(await page.evaluate(() => (window as unknown as { longest: number }).longest)).toBeLessThan(3000)
})

test('a big file with every row rewritten can be read and edited in the changes', async ({ startSession }) => {
  const rows = (name: string) => Array.from({ length: 5000 }, (_, i) => Array.from({ length: 50 }, (_, j) => `${name}${i * 7 + j}`).join(',')).join('\n')
  const [alice] = await startSession({ 'main.typ': 'Main', 'data.csv': rows('old') }, 'Alice')
  const { page, session: { api } } = alice
  expect((await page.context().request.put(`${api}/files/data.csv`, { data: rows('new') })).ok()).toBe(true)
  await alice.open('main.typ')
  await page.goto(`${alice.session.page('main.typ')}?changes=data.csv`)
  await expect(page.locator('.cm-line').getByText('old0,old1,')).toBeVisible()
  // Typing is refused until the file's live text connects. Put in as one edit, so that it is refused whole.
  await expect(async () => {
    await page.getByRole('textbox', { name: 'Uncommitted changes' }).press('ControlOrMeta+End')
    await page.keyboard.insertText(' typed')
    await expect(page.locator('.cm-line').getByText(' typed')).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect.poll(async () => (await page.context().request.get(`${api}/files/data.csv`)).text()).toBe(`${rows('new')} typed`)
})

test('a rename while the changes are open keeps the file open and unticked', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' edited')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Main edited')
  const panel = await alice.openChanges()
  const message = panel.getByLabel('What changed')
  await expect(message).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await page.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(message).toBeFocused()

  await tick(panel, 'main.typ')
  await panel.getByRole('row', { name: 'main.typ', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Edit file main.typ' })).toBeVisible()
  await bob.rename('main.typ', 'moved.typ')
  await expect(page.getByRole('link', { name: 'Edit file moved.typ' })).toBeVisible()
  await alice.openChanges()
  await expect(panel.getByRole('checkbox', { name: 'moved.typ', exact: true })).not.toBeChecked()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'Edit file moved.typ' }).click()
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
  const panel = await alice.openChanges()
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
  const panel = await alice.openChanges()
  const rows = panel.getByRole('row', { name: 'notes', exact: true })
  await expect(rows).toHaveCount(2)
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeVisible()
  await rows.first().click()
  await expect(panel.getByRole('row', { name: 'a.typ', exact: true })).toBeHidden()
  await rows.last().click()
  await expect(page).toHaveURL(/\?changes(&|$)/)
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
  await expect(async () => expect(await alice.savedText('moved.typ')).toBe('New notes')).toPass({ timeout: 20_000 })
})

test('renaming a folder leaves its unticked deleted file unticked', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'A', 'guides/gone.typ': 'Gone' }, 'Alice')
  const { page } = alice
  await alice.remove('guides/gone.typ')
  await alice.open('main.typ')
  const panel = await alice.openChanges()
  const gone = panel.getByRole('checkbox', { name: 'guides/gone.typ', exact: true })
  await expect(gone).toBeChecked()
  await tick(panel, 'guides/gone.typ')

  await page.keyboard.press('Escape')
  await page.getByRole('row', { name: 'guides', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('docs')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('row', { name: 'docs', exact: true })).toBeVisible()
  await alice.openChanges()
  await expect(panel.getByRole('checkbox', { name: 'docs/a.typ', exact: true })).toBeChecked()
  await expect(gone).not.toBeChecked()
})

test('an unticked file that is moved and rewritten stays off main, also as a deletion and a new file', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'The first guide', 'guides/b.typ': 'The second guide' }, 'Alice')
  const { page, session: { api, repo } } = alice
  const write = async (path: string, data: string) => expect((await page.context().request.put(`${api}/files/${path}`, { data })).ok()).toBe(true)
  await write('main.typ', 'New main')
  await write('guides/a.typ', 'Nothing like it was')
  await alice.open('main.typ')
  const panel = await alice.openChanges()
  const box = (name: string) => panel.getByRole('checkbox', { name, exact: true })
  await tick(panel, 'guides/a.typ')

  await page.keyboard.press('Escape')
  await page.getByRole('row', { name: 'guides', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('docs')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('row', { name: 'docs', exact: true })).toBeVisible()
  await alice.openChanges()
  await expect(box('docs/a.typ')).not.toBeChecked()
  await expect(box('guides/a.typ')).not.toBeChecked()

  // This one is still one change when it is unticked, and becomes two after that.
  await expect(box('guides/b.typ')).toBeHidden()
  await tick(panel, 'docs/b.typ')
  await write('docs/b.typ', 'Also rewritten')
  await expect(box('guides/b.typ')).not.toBeChecked()
  await expect(box('docs/b.typ')).not.toBeChecked()

  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('Committed to main').last()).toBeVisible()
  expect(server.read(repo, 'main.typ')).toBe('New main')
  expect(server.read(repo, 'guides/a.typ')).toBe('The first guide')
  expect(server.read(repo, 'guides/b.typ')).toBe('The second guide')
})

test('renaming a folder unticks neither a new file at an old path nor what was deleted at the new one', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'guides/a.typ': 'The first guide', 'guides/gone.typ': 'Gone', 'docs/gone.typ': 'Also gone' }, 'Alice')
  const { page, session: { api } } = alice
  const write = async (path: string, data: string) => expect((await page.context().request.put(`${api}/files/${path}`, { data })).ok()).toBe(true)
  await write('guides/a.typ', 'Nothing like it was')
  await alice.remove('guides/gone.typ')
  await alice.remove('docs/gone.typ')
  await alice.open('main.typ')
  const panel = await alice.openChanges()
  const box = (name: string) => panel.getByRole('checkbox', { name, exact: true })
  await tick(panel, 'guides/a.typ')
  await tick(panel, 'guides/gone.typ')

  await page.keyboard.press('Escape')
  await page.getByRole('row', { name: 'guides', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('docs')
  await page.keyboard.press('Enter')
  await alice.openChanges()
  await expect(box('docs/a.typ')).not.toBeChecked()
  await expect(box('guides/a.typ')).not.toBeChecked()
  await expect(box('guides/gone.typ')).not.toBeChecked()
  await expect(box('docs/gone.typ')).toBeChecked()

  await write('guides/a.typ', 'A new guide')
  await expect(box('guides/a.typ')).toBeChecked()
  await expect(box('docs/a.typ')).not.toBeChecked()
})

test('committing one of two changed files leaves the other uncommitted', async ({ startSession, server }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { repo } = alice.session
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  await alice.typeAtEndOf(1, ' from Alice')
  await bob.typeAtEndOf(1, ' from Bob')
  await expectText([alice], 'main.typ', 'Main from Alice')
  await expectText([bob], 'other.typ', 'Other from Bob')
  await expect(alice.page.getByRole('button', { name: '2 uncommitted changes' })).toBeVisible()

  await alice.commit('Change main', 'main.typ')
  expect(server.read(repo, 'main.typ')).toBe('Main from Alice')
  expect(server.read(repo, 'other.typ')).toBe('Other')
  expect(server.newestMessage(repo)).toMatch(/^Change main\n/)
  await expectText([bob], 'other.typ', 'Other from Bob')

  await expect(bob.page.getByRole('button', { name: '1 uncommitted change' })).toBeVisible()
  await bob.commit('Change other')
  expect(server.read(repo, 'main.typ')).toBe('Main from Alice')
  expect(server.read(repo, 'other.typ')).toBe('Other from Bob')
})

test('a workspace is read only until Edit, and pressing it together starts one session', async ({ openWorkspace, server }) => {
  const people = await openWorkspace({ 'main.typ': 'Main' }, 'Alice', 'Bob')
  const [alice, bob] = people
  for (const { page, session } of people) {
    await page.goto(session.page('main.typ'))
    await page.locator('.cm-content').click()
    await page.keyboard.type('Ignored')
    await expect(page.getByText('Press Edit to make changes')).toBeVisible()
  }
  expect(await alice.sessionIds()).toEqual([])

  await Promise.all(people.map(({ page }) => page.getByRole('button', { name: 'Edit', exact: true }).click()))
  for (const { page } of people) await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeHidden()
  expect(await alice.sessionIds()).toHaveLength(1)

  await alice.typeAtEndOf(1, ' together')
  await expect.poll(() => bob.text()).toBe('Main together')
  await bob.commit('Edit together')
  expect(server.read(alice.session.repo, 'main.typ')).toBe('Main together')
})

test('an open image keeps its shape, and is never larger than it is or than fits', async ({ startSession }) => {
  const [{ page, session }] = await startSession(
    { 'main.typ': '', 'wide.png': png(2400, 600), 'tall.png': png(600, 2400), 'small.png': png(40, 40) },
    'Alice',
  )
  const size = async (path: string) => {
    await page.goto(session.page(path))
    const image = page.getByRole('img', { name: path })
    await expect.poll(() => image.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth)).toBeTruthy()
    await expect(image, 'shows where it is transparent').toHaveCSS('background-image', /conic-gradient/)
    const { width, height } = (await image.boundingBox())!
    return [Math.round(width), Math.round(height)]
  }
  expect(await size('wide.png')).toEqual([480, 120])
  expect(await size('tall.png')).toEqual([120, 480])
  expect(await size('small.png')).toEqual([40, 40])

  await page.setViewportSize({ width: 1280, height: 400 })
  const [width, height] = await size('tall.png')
  expect(height).toBeLessThan(400)
  expect(Math.abs(height / width - 4)).toBeLessThan(0.1)
})

test('an open SVG is drawn, and its scripts never run as the site', async ({ startSession }) => {
  const script = `<script>localStorage.setItem('ran', 'yes')</script>`
  const [{ page, session }] = await startSession({ 'main.typ': '', 'logo.svg': picture('red').replace('</svg>', `${script}</svg>`) }, 'Alice')
  await page.goto(session.page('logo.svg'))
  const image = page.getByRole('img', { name: 'logo.svg' })
  await expect.poll(() => image.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(40)
  // An image itself never runs scripts, but one opened in a tab of its own does, as the site its address is on.
  await expect(image).toHaveAttribute('src', /^data:image\/svg\+xml/)
  expect(await page.evaluate(() => localStorage.getItem('ran'))).toBeNull()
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
  await expect(page.getByRole('menuitem')).toHaveText([/^Rename/, 'Duplicate', 'Move', 'Open in new tab', 'Copy link', 'Copy path', 'Download', 'File history', 'New file', 'New folder', 'Upload files', /^Delete/])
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
  await expect(page.getByRole('menuitem')).toHaveText(['Open in new tab', 'Copy link', 'Copy path', 'Download', 'File history'])
})

test('a new folder takes an uploaded image, which goes into the open document', async ({ startSession }) => {
  const [alice] = await startSession({ 'guides/main.typ': '= Venue\n\nRooms', 'notes.typ': 'Notes' }, 'Alice')
  const { page } = alice
  await alice.open('guides/main.typ')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => files.getByRole('row', { name, exact: true })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  await expect(page.getByRole('button', { name: 'Upload files to guides' })).toBeVisible()

  await row('notes.typ').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New folder' }).click()
  await page.getByLabel('Folder name').fill('pictures')
  await page.keyboard.press('Enter')
  await expect(row('pictures')).toBeVisible()

  const choosing = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload files to pictures' }).click()
  await (await choosing).setFiles({ name: 'map.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByText('To the folder pictures')).toBeVisible()
  await expect(row('map.png')).toBeVisible()
  await page.getByRole('button', { name: 'Insert in main.typ' }).click()
  await expect.poll(() => alice.text()).toBe('= Venue\n#image("../pictures/map.png")\n\nRooms')

  // Later, from the image's own menu; the cursor is still on the line of the first.
  await row('map.png').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Insert in main.typ' }).click()
  await expect.poll(() => alice.text()).toBe('= Venue\n#image("../pictures/map.png")\n#image("../pictures/map.png")\n\nRooms')

  // Inside code, where `#` is an error, it goes below that code.
  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('#let cover() = {\n  1\n}\nEnd')
  await page.locator('.cm-line', { hasText: '1' }).click()
  await row('map.png').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Insert in main.typ' }).click()
  await expect.poll(() => alice.text()).toBe('#let cover() = {\n  1\n}\n#image("../pictures/map.png")\nEnd')

  const code = '#let snippet = ```text\nexample\n```\n#let sample = (`a\n(b`, "c\n(d")\n'
  const sample = '\n\n````text\n``` {\n````'
  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(`${code}Introduction${sample}`)
  await page.locator('.cm-line', { hasText: 'Introduction' }).click()
  await row('map.png').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Insert in main.typ' }).click()
  await expect.poll(() => alice.text()).toBe(`${code}Introduction\n#image("../pictures/map.png")${sample}`)
})

test('a folder with nothing in it can be renamed and deleted', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => files.getByRole('row', { name, exact: true })
  const choose = async (name: string, action: string | RegExp) => {
    await row(name).click({ button: 'right' })
    await page.getByRole('menuitem', { name: action }).click()
  }
  // A browser would turn `drafts/../main.typ` into `main.typ`, and empty that file.
  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByLabel('Folder name').fill('drafts/..')
  await page.keyboard.press('Enter')
  await expect(page.getByText("drafts/.. can't be used as a name")).toBeVisible()
  await expect(row('drafts')).toHaveCount(0)

  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByLabel('Folder name').fill('drafts')
  await page.keyboard.press('Enter')
  await choose('drafts', /^Rename/)
  await page.getByLabel('New name').fill('sponsors')
  await page.keyboard.press('Enter')
  await expect(row('drafts')).toHaveCount(0)

  await expect(page.getByRole('button', { name: 'Upload files to sponsors' })).toBeVisible()
  await page.getByRole('button', { name: 'New file' }).click()
  await page.getByLabel('File name').fill('handout.typ')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/sponsors(\/|%2F)handout\.typ/)

  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByLabel('Folder name').fill('spare')
  await page.keyboard.press('Enter')
  await choose('spare', /^Delete/)
  await expect(row('spare')).toHaveCount(0)
  await expect(row('handout.typ')).toBeVisible()
})

test('a file that opens late leaves the focus in the name being typed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage(async (message) => {
      if (typeof message !== 'string' && message.includes('late.typ')) await released
      ws.send(message)
    })
  })
  await page.reload()
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'New file' }).click()
  await page.getByLabel('File name').fill('late.typ')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/late\.typ/)

  await page.getByRole('button', { name: 'New folder' }).click()
  const name = page.getByLabel('Folder name')
  await name.pressSequentially('spon')
  release()
  await expect(page.locator('.cm-content')).toBeVisible()
  await page.keyboard.type('sors')
  await expect(name).toHaveValue('sponsors')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('row', { name: 'sponsors', exact: true })).toBeVisible()
  expect(await alice.text()).toBe('')
})

test('the row a menu was opened on is outlined until the menu closes', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'drafts/intro.typ': 'Intro' }, 'Alice')
  const { page } = alice
  await alice.open('drafts/intro.typ')
  await alice.open('main.typ')
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })
  const seesOutlined = async (outlined: string[]) => {
    for (const name of ['main.typ', 'drafts', 'intro.typ']) {
      await expect(row(name)).toHaveCSS('outline-style', outlined.includes(name) ? 'solid' : 'none')
    }
  }

  await seesOutlined([])
  await row('intro.typ').click({ button: 'right' })
  await seesOutlined(['intro.typ'])
  await expect(row('main.typ')).toHaveAttribute('aria-selected', 'true')

  // The layer behind the menu covers the tree, so this clicks at a place, not on the row.
  const drafts = (await row('drafts').boundingBox())!
  await page.mouse.click(drafts.x + 40, drafts.y + drafts.height / 2, { button: 'right' })
  await seesOutlined(['drafts'])
  await page.keyboard.press('Escape')
  await seesOutlined([])

  await row('main.typ').click({ button: 'right' })
  await seesOutlined(['main.typ'])
  await page.getByRole('menuitem', { name: 'Copy path', exact: true }).click()
  await seesOutlined([])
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

test('a long list of changes scrolls above the message and Commit', async ({ startSession }) => {
  const paths = Array.from({ length: 30 }, (_, i) => `part-${i + 10}.typ`)
  const [alice] = await startSession(Object.fromEntries(paths.map((path) => [path, 'Part'])), 'Alice')
  const { page, session } = alice
  for (const path of paths) expect((await page.context().request.put(`${session.api}/files/${path}`, { data: 'New part' })).ok()).toBe(true)
  await alice.open('part-10.typ')
  await expect(page.getByRole('button', { name: '30 uncommitted changes' })).toBeVisible()
  const panel = await alice.openChanges()
  const list = panel.getByRole('treegrid', { name: 'Changed files' })
  const message = panel.getByRole('textbox')
  await expect(message).toBeInViewport({ ratio: 1 })
  const [listBox, messageBox] = [(await list.boundingBox())!, (await message.boundingBox())!]
  expect(listBox.y + listBox.height).toBeLessThanOrEqual(messageBox.y)

  await list.evaluate((dom) => dom.scrollTo(0, dom.scrollHeight))
  await expect(list.getByRole('row', { name: /part-39\.typ/ })).toBeInViewport({ ratio: 1 })
  await expect(panel.getByRole('button', { name: 'Commit 30 files to main' })).toBeInViewport({ ratio: 1 })
})

test('a line shows under the title of the files to commit while they are scrolled', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await Promise.all(Array.from({ length: 40 }, (_, i) => alice.replace(`part-${i + 10}.typ`, 'Part')))
  await alice.open('main.typ')
  const panel = await alice.openChanges()
  const header = panel.getByText('Files to commit').locator('../..')
  const tree = panel.getByRole('treegrid', { name: 'Changed files' })
  await expect(tree.getByRole('row', { name: 'part-10.typ' })).toBeVisible()
  await expect(header).toHaveCSS('box-shadow', 'none')
  await tree.hover()
  await page.mouse.wheel(0, 45)
  await expect(header).not.toHaveCSS('box-shadow', 'none')
  await page.mouse.wheel(0, -100)
  await expect(header).toHaveCSS('box-shadow', 'none')
})

test('a file whose ending is also the name of an object method is listed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes.constructor': 'Notes' }, 'Alice')
  await alice.open('main.typ')
  await expect(alice.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'notes.constructor' })).toBeVisible()
})

test('the bottom bar shows where the cursor is after switching files', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.goToEndOf(3)
  await expect(page.getByText('Ln 3, Col 6')).toBeVisible()
  await page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'other.typ' }).click()
  await expect(page.locator('.cm-content')).toHaveText('Other')
  await expect(page.getByText('Ln 1, Col 1')).toBeVisible()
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

test('the open tab scrolls into view, clear of where the tabs fade out', async ({ startSession }) => {
  const names = Array.from({ length: 10 }, (_, i) => `chapter-number-${i}.typ`)
  const [alice] = await startSession(Object.fromEntries(names.map((name) => [name, name])), 'Alice')
  const { page } = alice
  // Files opened by their address keep their tabs.
  for (const name of names) await alice.open(name)
  const tabs = page.getByRole('tablist', { name: 'Open files' })
  const tab = (name: string) => tabs.getByRole('tab', { name })
  const mask = () => tabs.evaluate((list) => {
    const style = getComputedStyle(list.parentElement!)
    return [style.getPropertyValue('--fade-left'), style.getPropertyValue('--fade-right')]
  })
  await expect(tab(names[9])).toBeInViewport({ ratio: 1 })
  await expect.poll(mask).toEqual(['32px', '0px'])
  await alice.switchTo(names[0])
  await expect(tab(names[0])).toBeInViewport({ ratio: 1 })
  await expect.poll(mask).toEqual(['0px', '32px'])
  await alice.switchTo(names[5])
  await expect(tab(names[5])).toBeInViewport({ ratio: 1 })
  await expect.poll(mask).toEqual(['32px', '32px'])

  // A row hardly wider than the tab still shows all of it.
  await alice.switchTo(names[9])
  await tabs.evaluate((list) => {
    list.parentElement!.style.width = `${list.querySelector<HTMLElement>('[aria-selected=true]')!.offsetWidth + 10}px`
  })
  await expect.poll(() => tabs.evaluate((list) => list.parentElement!.clientWidth)).toBeLessThan(240)
  await expect(tab(names[9]).getByRole('button')).toBeInViewport({ ratio: 1 })
})

test('a copy or download has what was just typed, also when that is slow to arrive', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  // Typing reaches the server a second late; requests don't.
  await page.routeWebSocket(/\/live\?/, (ws) => {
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

test('a commit has what was just typed, also when that is slow to arrive', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  // Typing reaches the server late; requests don't.
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => void setTimeout(() => server.send(message), 4000))
  })
  await page.reload()
  await alice.open('main.typ')
  await alice.insertAtEndOf(1, ' first')
  const panel = await alice.openChanges()
  await panel.getByLabel('What changed').fill('Add the end')
  await page.keyboard.press('Escape')
  await alice.insertAtEndOf(1, ' last')
  await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('Committed to main')).toBeVisible()
  const { commit } = await (await page.request.get(`${alice.session.workspaceApi}/main`)).json()
  const committed = await page.request.get(`${alice.session.workspaceApi}/history/${commit}/files/main.typ`)
  expect(await committed.text()).toBe('Main first last')
})

test('a commit still warns about a document that text slow to arrive breaks', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  let lateMs = 0
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => void setTimeout(() => server.send(message), lateMs))
  })
  await page.reload()
  await alice.open('main.typ')
  await alice.insertAtEndOf(1, ' first')
  const panel = await alice.openChanges()
  const commit = panel.getByRole('button', { name: 'Commit 1 file to main' })
  await expect(commit).toBeEnabled()
  await page.keyboard.press('Escape')
  await alice.seesSaved()
  // Together longer than a check may take.
  await page.route('**/check', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 5000))
    await route.continue()
  })
  lateMs = 7000
  await alice.insertAtEndOf(1, ' #nothing')
  await alice.openChanges()
  await commit.click()
  await expect(panel.getByRole('button', { name: 'Commit anyway' })).toBeVisible()
  await expect(page.getByText('Committed to main')).toHaveCount(0)
})

test('a commit stops when someone deletes the file before what was just typed arrives', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice', 'Bob')
  const { page } = alice
  let isHeld = false
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => void (isHeld || server.send(message)))
  })
  await page.reload()
  await alice.open('main.typ')
  await alice.insertAtEndOf(1, ' first')
  const panel = await alice.openChanges()
  const commit = panel.getByRole('button', { name: 'Commit 1 file to main' })
  await expect(commit).toBeEnabled()
  await page.keyboard.press('Escape')
  await alice.seesSaved()
  isHeld = true
  await alice.insertAtEndOf(1, ' last')
  await alice.openChanges()
  await commit.click()
  await bob.remove('main.typ')
  await expect(panel.getByText("Couldn't commit: What you typed last hasn't reached the server yet.")).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('Committed to main')).toHaveCount(0)
})

for (const [without, isOffline] of [
  ['a connection', true],
  ['a server that answers what is typed', false],
] as const) {
  test(`a commit without ${without} fails instead of waiting for one`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
    const { page } = alice
    let isHeld = false
    await page.routeWebSocket(/\/live\?/, (ws) => {
      const server = ws.connectToServer()
      ws.onMessage((message) => void (isHeld || server.send(message)))
    })
    await page.reload()
    await alice.open('main.typ')
    await alice.insertAtEndOf(1, ' first')
    const panel = await alice.openChanges()
    const commit = panel.getByRole('button', { name: 'Commit 1 file to main' })
    await expect(commit).toBeEnabled()
    await page.keyboard.press('Escape')
    await alice.seesSaved()
    isHeld = true
    await page.context().setOffline(isOffline)
    await alice.insertAtEndOf(1, ' last')
    await alice.openChanges()
    await commit.click()
    await expect(panel.getByText("Couldn't commit: What you typed last hasn't reached the server yet.")).toBeVisible({ timeout: 15_000 })
    await expect(commit).toBeEnabled()
    await expect(page.getByText('Committed to main')).toHaveCount(0)
  })
}

test('no request about the session overtakes what was just typed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  let isHeld = false
  const held: (() => void)[] = []
  await page.routeWebSocket(/\/live\?/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => {
      if (isHeld) held.push(() => server.send(message))
      else server.send(message)
    })
  })
  await page.reload()
  await alice.open('main.typ')
  await expect(alice.preview).toContainText('Main', LOADING)
  await alice.insertAtEndOf(1, ' first')
  const panel = await alice.openChanges()
  await expect(panel.getByRole('button', { name: 'Commit 1 file to main' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await alice.seesSaved()
  await page.waitForLoadState('networkidle')

  const asked: string[] = []
  page.context().on('request', (request) => {
    const about = /\/sessions\/[^/]+\/?(.*)$/.exec(new URL(request.url()).pathname)
    if (about) asked.push(about[1])
  })
  isHeld = true
  await alice.insertAtEndOf(1, ' last')
  await expect.poll(() => held.length).toBeGreaterThan(0)

  // Everything here asks the server something about the session.
  const row = page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ', exact: true })
  const exported = page.context().waitForEvent('response', (response) => response.url().includes('/pdf?main=main.typ'))
  await page.getByRole('link', { name: 'Export PDF' }).click()
  await page.bringToFront()
  await row.click({ button: 'right' })
  const download = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'Download' }).click()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await page.waitForTimeout(1000)
  expect(asked).toEqual([])

  isHeld = false
  for (const send of held) send()
  expect((await exported).status()).toBe(200)
  expect(readFileSync(await (await download).path(), 'utf8')).toBe('Main first last')
  await expect.poll(() => asked).toEqual(expect.arrayContaining(['save', 'check', 'open-commit', 'duplicate', 'commit', 'pdf']))
})

test('the file tree shows a deleted file beside the folder that took its name, and the other way around', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', forms: 'A file', 'notes/old.typ': 'Old' }, 'Alice')
  await alice.open('main.typ')
  await alice.remove('forms')
  await alice.replace('forms/waiver.typ', 'Waiver')
  await alice.remove('notes/old.typ')
  await alice.replace('notes', 'A file now')

  const names = alice.page.getByRole('treegrid', { name: 'Files' }).getByRole('row')
  // Until then, the file has the name of the folder to click.
  await expect(names).toHaveText([/^forms$/, /^notes$/, /^formsD$/, /^main\.typ$/, /^notesA$/])
  for (const folder of ['forms', 'notes']) await names.filter({ hasText: new RegExp(`^${folder}$`) }).click()
  await expect(names).toHaveText([/^forms$/, /^waiver\.typA$/, /^notes$/, /^old\.typD$/, /^formsD$/, /^main\.typ$/, /^notesA$/])
})

test('files and folders can be dragged to another folder and to the top', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'notes.typ': 'Notes', 'forms/waiver.typ': 'Waiver', 'forms/notes.typ': 'Other notes', 'old/2025/rooms.typ': 'Rooms' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const tree = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => tree.getByRole('row', { name, exact: true })

  for (const folder of ['forms', 'old', '2025']) await row(folder).click()

  // Onto a folder. Dragging a file doesn't open it.
  await row('main.typ').dragTo(row('old'))
  await expect.poll(() => alice.savedText('old/main.typ')).toBe('Main')
  await expect(page).toHaveURL(/old\/main\.typ/)

  // Onto a file, which stands for its folder. An open folder stays open.
  await row('2025').dragTo(row('waiver.typ'))
  await expect.poll(() => alice.savedText('forms/2025/rooms.typ')).toBe('Rooms')
  await expect(tree.getByRole('row')).toHaveText([/^forms/, /^2025/, /^rooms/, /^notes/, /^waiver/, /^old/, /^main/, /^notes/])
  await expect(page).toHaveURL(/old\/main\.typ/)

  // A name that is taken there stays where it is.
  await tree.getByRole('row', { name: 'notes.typ', exact: true }).last().dragTo(row('forms'))
  await expect(page.getByText('forms/notes.typ already exists')).toBeVisible()
  expect(await alice.savedText('notes.typ')).toBe('Notes')

  // To the empty space under the rows.
  const box = (await tree.boundingBox())!
  await row('rooms.typ').dragTo(tree, { targetPosition: { x: box.width / 2, y: box.height - 40 } })
  await expect.poll(() => alice.savedText('rooms.typ')).toBe('Rooms')
  await expect(page).toHaveURL(/old\/main\.typ/)
})

test('a file or folder dropped where it already is, or in itself, stays there', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'forms/waiver.typ': 'Waiver', 'forms/old/rooms.typ': 'Rooms' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const moves: string[] = []
  page.on('request', (request) => void (request.url().endsWith('/rename') && moves.push(request.url())))
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })

  for (const folder of ['forms', 'old']) await row(folder).click()

  await row('waiver.typ').dragTo(row('forms'))
  await row('forms').dragTo(row('rooms.typ'))
  await row('forms').dragTo(row('main.typ'))
  // The last one works, so the ones before had their chance.
  await row('rooms.typ').dragTo(row('forms'))
  await expect.poll(() => alice.savedText('forms/rooms.typ')).toBe('Rooms')
  expect(moves).toHaveLength(1)
})

/** Rows ignore the mouse while the list scrolls, and Playwright scrolls it more to get at them. */
const stoppedScrolling = (row: Locator) =>
  expect.poll(() => row.evaluate((el) => getComputedStyle(el).pointerEvents)).not.toBe('none')

test('a file can be dragged to a closed folder that was scrolled out of sight', async ({ startSession }) => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`part-${i + 10}.typ`, 'Part']))
  const [alice] = await startSession({ ...many, 'forms/old/rooms.typ': 'Rooms' }, 'Alice')
  const { page } = alice
  await alice.open('part-10.typ')
  const tree = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => tree.getByRole('row', { name, exact: true })
  await expect(row('forms')).toBeVisible()
  await expect(row('old')).toBeHidden()
  await tree.hover()
  await page.mouse.wheel(0, 5000)
  await expect(row('forms')).not.toBeInViewport()

  await stoppedScrolling(row('part-69.typ'))
  await row('part-69.typ').hover()
  await page.mouse.down()
  await row('part-68.typ').hover()
  // Browsers scroll by themselves near the edge, but not dependably for a test's mouse.
  await tree.evaluate((list) => list.scrollTo(0, 0))
  // A hand is never still: the folder opens once the pointer has moved within it.
  await expect(async () => {
    for (const x of [80, 84, 88]) await row('forms').hover({ position: { x, y: 10 } })
    await expect(row('old')).toBeVisible({ timeout: 2000 })
  }).toPass()
  for (const x of [80, 84]) await row('old').hover({ position: { x, y: 10 } })
  await page.mouse.up()
  await expect.poll(() => alice.savedText('forms/old/part-69.typ')).toBe('Part')
})

test('only someone editing can drag files', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'forms/waiver.typ': 'Waiver' }, 'Alice')
  const { page } = alice
  await page.goto(alice.session.page('main.typ'))
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })
  await expect(row('main.typ')).toBeVisible()
  await expect(row('main.typ')).not.toHaveAttribute('draggable', 'true')
})

test('a file can be moved to a folder by dragging it with the keyboard', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'forms/waiver.typ': 'Waiver' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ', exact: true }).click()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Drop on forms' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => alice.savedText('forms/main.typ')).toBe('Main')
})

test('a file dropped on the editor changes nothing', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'forms/waiver.typ': 'Waiver' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name, exact: true })
  const editor = page.locator('.cm-content')
  await row('forms').click()
  await row('waiver.typ').dragTo(editor)
  // The next one works, so the one before had its chance.
  await row('waiver.typ').dragTo(row('main.typ'))
  await expect.poll(() => alice.savedText('waiver.typ')).toBe('Waiver')
  await expect(editor).toHaveText('Main')
})

test('a file goes to the folder that scrolled under a still pointer', async ({ startSession }) => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`part-${i + 10}.typ`, 'Part']))
  const [alice] = await startSession({ ...many, 'forms/waiver.typ': 'Waiver' }, 'Alice')
  const { page } = alice
  await alice.open('part-10.typ')
  const tree = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => tree.getByRole('row', { name, exact: true })
  const box = (await row('forms').boundingBox())!
  const [x, y] = [box.x + 80, box.y + 10]
  await tree.hover()
  await page.mouse.wheel(0, 5000)
  await expect(row('forms')).not.toBeInViewport()

  await stoppedScrolling(row('part-69.typ'))
  await row('part-69.typ').hover()
  await page.mouse.down()
  await page.mouse.move(x - 4, y)
  await page.mouse.move(x, y)
  await tree.evaluate((list) => list.scrollTo(0, 0))
  await expect(row('forms')).toBeInViewport()
  // Browsers keep reporting a drag that stays put.
  await expect(async () => {
    await page.mouse.move(x, y)
    await expect(row('forms')).toHaveAttribute('data-drop-target', 'true', { timeout: 200 })
  }).toPass()
  await page.mouse.up()
  await expect.poll(() => alice.savedText('forms/part-69.typ')).toBe('Part')
})

test('a folder dropped on itself at the edge of the list stays there', async ({ startSession }) => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`part-${i + 10}.typ`, 'Part']))
  const [alice] = await startSession({ ...many, 'forms/old/rooms.typ': 'Rooms' }, 'Alice')
  const { page } = alice
  await alice.open('part-10.typ')
  const tree = page.getByRole('treegrid', { name: 'Files' })
  const row = (name: string) => tree.getByRole('row', { name, exact: true })
  for (const folder of ['forms', 'old']) await row(folder).click()
  const distance = (await row('old').boundingBox())!.y - (await tree.boundingBox())!.y
  await tree.evaluate((list, top) => list.scrollTo(0, top), distance)
  await expect(row('forms')).not.toBeInViewport()

  await stoppedScrolling(row('old'))
  await row('old').hover({ position: { x: 80, y: 8 } })
  await page.mouse.down()
  for (const x of [84, 90, 94]) await row('old').hover({ position: { x, y: 10 } })
  await page.mouse.up()
  await tree.evaluate((list) => list.scrollTo(0, 0))
  await expect(row('forms')).toBeInViewport({ ratio: 1 })
  await stoppedScrolling(row('part-11.typ'))
  // The next one works, so the one before had its chance.
  await row('part-11.typ').dragTo(row('rooms.typ'))
  await expect.poll(() => alice.savedText('forms/old/part-11.typ')).toBe('Part')
  expect(await alice.savedText('forms/old/rooms.typ')).toBe('Rooms')
})
