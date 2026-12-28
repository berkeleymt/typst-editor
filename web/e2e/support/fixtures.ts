/**
 * People editing together, each in a browser of their own.
 *
 * Everything that depends on how the screens look is in `Person`, so a change
 * to them is a change here and not in every test.
 */
import { type APIResponse, type BrowserContext, expect, type Locator, type Page, test as base } from '@playwright/test'

import { Network } from './network.ts'
import { Server } from './server.ts'

export { expect }

/** The first preview in a browser waits for the compiler to load, and the first completion for the language server. */
export const LOADING = { timeout: 90_000 }

/** Fails with what the server said unless it answered that all is well. */
async function ok(answer: APIResponse | Promise<APIResponse>): Promise<APIResponse> {
  const response = await answer
  expect(response.ok(), await response.text()).toBe(true)
  return response
}

/** The lines of the changes show a moment before their files have connected, and until then typing in them is refused. */
export const canType = (page: Page) =>
  page.locator('.cm-content').evaluate((dom) => {
    const { view } = (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile
    const lines = [...dom.querySelectorAll('.cm-line:not(.cm-diff-removed, .cm-diff-note, .cm-diff-file)')]
    return lines.every((line) => view.state.update({ changes: { from: view.posAtDOM(line), insert: 'x' } }).docChanged)
  })

export class Person {
  readonly name: string
  readonly page: Page
  readonly network: Network
  private readonly context: BrowserContext
  private vim = false
  readonly session: Session

  constructor(name: string, { page, network }: Browser, session: Session) {
    this.name = name
    this.page = page
    this.network = network
    this.context = page.context()
    this.session = session
  }

  /** The text of the open file. */
  get content() {
    return this.page.locator('.cm-content')
  }

  /** A second tab in the same browser. */
  async openTab() {
    return new Person(this.name, { page: await this.context.newPage(), network: this.network }, this.session)
  }

  /** A file or folder in the file tree. */
  fileRow(name: string) {
    return this.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name })
  }

  /** Picks something from the menu of a file or folder in the tree. */
  async chooseForFile(name: string, action: string) {
    await this.fileRow(name).click({ button: 'right' })
    await this.page.getByRole('menuitem', { name: action, exact: true }).click()
  }

  /** Picks something from the title bar's menu. */
  async chooseFromMore(action: string) {
    await this.page.getByRole('button', { name: 'More', exact: true }).click()
    await this.page.getByRole('menuitem', { name: action }).click()
  }

  /** Uses vim keys from the next `open` on. */
  async useVim() {
    await this.page.addInitScript(() => localStorage.setItem('typst-editor:vim', 'on'))
    this.vim = true
  }

  /** Has the pages loaded from now on see a Mac, where shortcuts use ⌘. */
  async useMac() {
    await this.page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
  }

  /** Turns vim keys on or off while a file is open. */
  async toggleVim() {
    await this.page.getByRole('button', { name: 'Editor settings' }).click()
    await this.page.getByText('Vim keys').click()
    await this.page.keyboard.press('Escape')
  }

  /** Loads the workspace with this file open for editing. */
  async open(path: string) {
    await this.page.goto(this.session.link(path))
    await this.content.waitFor()
  }

  /** Loads the workspace showing every uncommitted change, scrolled to this file's. */
  async showChanges(path: string) {
    await this.page.goto(`${new URL(this.page.url()).pathname}?file=${path}&changes=${path}`)
  }

  /** Changes these files as an upload does, and shows the changes from the first of them on. */
  async makeChanges(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) await this.replace(path, text)
    const [first] = Object.keys(files)
    await this.showChanges(first)
    // The others can be too far down to be there.
    await expect(this.page.getByRole('link', { name: `Edit file ${first}` })).toBeVisible()
    await expect(this.page.getByText('Loading…')).toHaveCount(0)
  }

  /** The same, once every changed file has connected and can be typed in. */
  async editChanges(files: Record<string, string>) {
    await this.makeChanges(files)
    await expect.poll(() => canType(this.page)).toBe(true)
  }

  /** Moves to another file without loading the page again, so it works offline. */
  async switchTo(path: string) {
    // None if the open file was deleted.
    const before = await this.page.$('.cm-content')
    const isThere = await this.page.evaluate((url) => {
      // A page whose file was renamed goes to the new name by itself.
      if (decodeURI(new URL(url, location.href).pathname) === decodeURI(location.pathname)) return true
      window.history.pushState({}, '', url)
      return false
    }, this.session.page(path))
    if (!isThere) await before?.waitForElementState('hidden')
    await this.content.waitFor()
  }

  /** The open file's text. */
  text(): Promise<string> {
    return this.content.evaluate((content) => {
      const copy = content.cloneNode(true) as HTMLElement
      copy.querySelectorAll('.cm-conflictButtons').forEach((buttons) => buttons.remove())
      return [...copy.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\n')
    })
  }

  /** The lines marked as different from the default branch, as `number kind`. */
  markedLines(): Promise<string[]> {
    return this.content.evaluate((content) => {
      const lines = [...content.querySelectorAll('.cm-line')].map((line) => line.getBoundingClientRect())
      return [...document.querySelectorAll('.cm-diff-numbers .cm-change')].map((mark) => {
        const { top, bottom } = mark.parentElement!.getBoundingClientRect()
        const line = lines.findIndex((box) => box.top < (top + bottom) / 2 && box.bottom > (top + bottom) / 2)
        return `${line + 1} ${mark.classList[1].replace('cm-change-', '')}`
      })
    })
  }

  /** Clicks the nth mark in the gutter, counting from 1. */
  async clickMark(n: number) {
    await this.page.locator('.cm-diff-numbers .cm-change').nth(n - 1).click()
  }

  /** What an opened change shows was there before, and the new lines it points out. */
  openedChange(): Promise<{ before: string[]; after: string[] }> {
    return this.content.evaluate((content) => {
      const texts = (selector: string) => [...content.querySelectorAll(selector)].map((line) => line.textContent)
      return { before: texts('.cm-diff-removed'), after: texts('.cm-diff-added') }
    })
  }

  /** Puts the cursor at the end of a line, counting from 1. */
  async goToEndOf(line: number) {
    await this.content.locator('.cm-line').nth(line - 1).click()
    await this.page.keyboard.press('End')
  }

  /** Types at the end of a line, one key at a time. */
  typeAtEndOf(line: number, text: string) {
    return this.appendTo(line, () => this.type(text))
  }

  /** Puts this in at the end of a line all at once. Undo takes typing back in parts if it paused on the way. */
  insertAtEndOf(line: number, text: string) {
    return this.appendTo(line, () => this.page.keyboard.insertText(text))
  }

  /** Writes at the end of a line, in insert mode where there are vim keys. */
  private async appendTo(line: number, write: () => Promise<void>) {
    await this.goToEndOf(line)
    if (this.vim) await this.page.keyboard.press('A')
    await write()
    if (this.vim) await this.page.keyboard.press('Escape')
  }

  /** Types wherever the cursor is now. */
  async type(text: string) {
    await this.page.keyboard.type(text, { delay: 15 })
  }

  /** Swaps the open file's whole text for this, pasted in one go. */
  async replaceText(text: string) {
    await this.content.click()
    await this.page.keyboard.press('Control+a')
    await this.paste(text)
  }

  /** Pastes this over whatever is selected. */
  async paste(text: string) {
    await this.content.evaluate((content, pasted) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', pasted)
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, text)
  }

  async deleteLastCharacters(line: number, count: number) {
    await this.goToEndOf(line)
    for (let i = 0; i < count; i++) await this.page.keyboard.press('Backspace')
  }

  async undo() {
    await this.content.press(this.vim ? 'u' : 'Control+z')
  }

  async redo() {
    await this.content.press(this.vim ? 'Control+r' : 'Control+Shift+Z')
  }

  async goOffline() {
    await this.context.setOffline(true)
    await this.seesOffline()
  }

  async goOnline() {
    await this.context.setOffline(false)
  }

  async seesOffline(timeout?: number) {
    await this.page.getByText('Disconnected.').waitFor({ timeout })
  }

  /** Signs out as another tab would, leaving this page as it is. */
  async signOutElsewhere() {
    await ok(this.context.request.post('/auth/logout'))
  }

  /** Waits until the page says that everything typed here is saved. */
  async seesSaved() {
    await this.page.getByRole('button', { name: /, history$/ }).locator('[aria-busy=false]').waitFor()
  }

  /** The list of what isn't committed, which the button at the top opens once there is something. */
  async openChanges() {
    await this.page.getByRole('button', { name: /uncommitted changes?, history$/ }).click()
    return this.page.getByRole('group', { name: 'Changes', exact: true })
  }

  /** Commits these files to the default branch, or every changed file if none are named. */
  async commit(message: string, ...paths: string[]) {
    const { pathname } = new URL(this.page.url())
    if (!pathname.startsWith(this.session.workspacePage)) await this.page.goto(this.session.link())
    const panel = await this.openChanges()
    // What was just typed or changed through the API can take a moment to be saved and to reach the page.
    const [id] = await this.sessionIds()
    await expect(async () => {
      const { changes } = await (await this.context.request.get(`${this.session.workspaceApi}/sessions/${id}`)).json()
      const size = changes.length
      expect(size).toBeGreaterThan(0)
      await expect(panel.getByRole('button', { name: `Commit ${size} ${size === 1 ? 'file' : 'files'} to main`, exact: true })).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 20_000 })
    await panel.getByLabel('What changed').fill(message)
    if (paths.length > 0) {
      await tick(panel, 'All files')
      for (const path of paths) await tick(panel, path)
    }
    // The message about an earlier commit can still be on screen.
    const committed = this.page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/commit'))
    await panel.getByRole('button', { name: /^Commit \d+ files? to main$/ }).click()
    await committed
    // It stays open, over the rest of the page, when the commit is refused.
    await expect(panel).toBeHidden()
    await expect(this.page.getByText('Committed to main').last()).toBeVisible()
  }

  /** Commits every change through the API, and gives null when the default branch already has all of it. */
  async commitIfChanged(message: string): Promise<string | null> {
    const response = await ok(this.context.request.post(`${this.session.api}/commit`, { data: { message } }))
    return (await response.json()).commit
  }

  /** Waits until the file conflicts with main, and keeps one side. For several files, main's versions first: rebasing is for all of them. */
  async settle(path: string, keep: 'mine' | 'theirs') {
    const { request } = this.context
    await expect
      .poll(async () => {
        const session = await (await request.get(this.session.api)).json()
        return [...session.conflicts, ...session.unsettled].some((conflict: { path: string }) => conflict.path === path)
      })
      .toBe(true)
    const mine = await request.get(`${this.session.api}/files/${path}`)
    await ok(request.post(`${this.session.api}/rebase`, { data: {} }))
    if (keep === 'mine' && mine.ok()) await this.replace(path, await mine.body())
    await ok(request.post(`${this.session.api}/settle`, { data: { path, keep: keep === 'mine' ? 'current' : 'theirs' } }))
  }

  /** Replaces the whole file through the API, as an upload does. */
  async replace(path: string, content: string | Buffer) {
    await ok(this.context.request.put(`${this.session.api}/files/${path}`, { data: content }))
  }

  /** Starts a session through the API, for these people to be in. */
  async startEditing(people: Person[]) {
    const { workspace, workspaceApi, repo } = this.session
    const started = await ok(this.context.request.post(`${workspaceApi}/sessions`, { data: {} }))
    const session = new Session(workspace, repo, (await started.json()).id)
    return people.map(({ name, page, network }) => new Person(name, { page, network }, session))
  }

  /** The workspace's sessions. */
  async sessionIds(): Promise<string[]> {
    const response = await ok(this.context.request.get(this.session.workspaceApi))
    return (await response.json()).sessions.map(({ id }: { id: string }) => id)
  }

  /** The pages in the preview. They also hold CSS, which `getByText` matches too. */
  get preview() {
    return this.page.locator('.typst-pages')
  }

  /** The list of errors and warnings, opened from the bottom bar. */
  async openProblems(options?: { timeout?: number }) {
    await this.page.getByRole('button', { name: /^\d+ (error|warning)/ }).click(options)
    return this.page.getByRole('dialog', { name: 'Problems' })
  }

  async rename(from: string, to: string) {
    await ok(this.context.request.post(`${this.session.api}/rename`, { data: { from, to } }))
  }

  /** Drops the session's changes to a file, whoever made them. */
  async discard(path: string) {
    await ok(this.context.request.post(`${this.session.api}/discard`, { data: { path } }))
  }

  async remove(path: string) {
    await ok(this.context.request.delete(`${this.session.api}/files/${path}`))
  }

  /** The id of each of these files. */
  async idsOf(...paths: string[]): Promise<Map<string, string>> {
    const { files } = (await (await ok(this.context.request.get(this.session.api))).json()) as { files: { id: string; path: string }[] }
    return new Map(paths.map((path) => [path, files.find((file) => file.path === path)!.id]))
  }

  /** The file as the server has saved it to the session, or null while it has no such file. */
  async savedText(path: string): Promise<string | null> {
    // Not an error: one would end `expect.poll` instead of having it look again.
    const response = await this.context.request.get(`${this.session.api}/files/${path}`)
    if (response.status() === 404) return null
    return (await ok(response)).text()
  }

  /** The texts this page shows because they couldn't be sent, each in its file's tab. */
  async leftovers(): Promise<{ path: string; text: string }[]> {
    const { page, session } = this
    const before = page.url()
    const paths = await page.evaluate((key): string[] => {
      const { all } = JSON.parse(sessionStorage.getItem(key) ?? '{"all":[]}') as { all: { address: { show: { path?: string } }; isPassing: boolean }[] }
      return [...new Set(all.flatMap(({ address, isPassing }) => (isPassing ? [] : (address.show.path ?? []))))]
    }, `typst-editor:tab-list:${session.workspace}`)
    const found: { path: string; text: string }[] = []
    const goTo = async (url: string) => {
      await page.evaluate((url) => window.history.pushState({}, '', url), url)
      await page.waitForTimeout(100)
    }
    for (const path of paths) {
      await goTo(session.page(path))
      found.push(...(await this.leftoversHere()))
    }
    await goTo(before)
    return found
  }

  /** Those in the open tab, whose name can differ from theirs: deleting a renamed file gives its tab the committed name again. */
  leftoversHere(): Promise<{ path: string; text: string }[]> {
    return this.page.getByRole('region', { name: /^Your text of / }).evaluateAll((all) =>
      all.map((shown) => ({
        path: shown.ariaLabel!.replace('Your text of ', ''),
        text: [...shown.children[0].children].map((line) => line.children[2].textContent).join('\n'),
      })),
    )
  }
}

export class Session {
  readonly api: string
  readonly workspaceApi: string
  readonly repo: string
  private readonly id: string | null
  readonly workspace: string
  /** The workspace's own page. */
  readonly workspacePage: string

  /** `id` is null while nobody has pressed Edit. */
  constructor(workspace: string, repo: string, id: string | null) {
    this.repo = repo
    this.workspace = workspace
    this.workspaceApi = `/api/w/${workspace}`
    this.api = `${this.workspaceApi}/sessions/${id}`
    this.id = id
    this.workspacePage = `/${repo}`
  }

  /** The workspace with this file open, for reading or editing as before. */
  page(file: string) {
    return `${this.workspacePage}/${file.split('/').map(encodeURIComponent).join('/')}`
  }

  /** Opens the workspace, and the file if named, for editing, whatever this browser did before. */
  link(file?: string) {
    return `/w/${this.workspace}/s/${this.id}${file ? `?file=${encodeURIComponent(file)}` : ''}`
  }
}

/** Every one of them has exactly this text open, and the server has saved it. */
export async function expectText(people: Person[], path: string, text: string) {
  for (const person of people) {
    await expect.poll(() => person.text(), { message: `${path} in ${person.name}'s editor` }).toBe(text)
  }
  await expect.poll(() => people[0].savedText(path), { message: `${path} as saved` }).toBe(text)
}

type Browser = { page: Page; network: Network }

type Fixtures = {
  /** Signs someone new in, in a browser of their own. */
  signIn: (name: string) => Promise<Browser>
  /** Signs these people in to a new workspace that nobody is editing yet. */
  openWorkspace: (files: Record<string, string | Buffer>, ...names: string[]) => Promise<Person[]>
  /** Signs these people in to one new session on a new repository with these files. */
  startSession: (files: Record<string, string | Buffer>, ...names: string[]) => Promise<Person[]>
}

export const test = base.extend<Fixtures, { server: Server }>({
  server: [
    // oxlint-disable-next-line no-empty-pattern
    async ({}, provide, { parallelIndex }) => {
      const server = new Server(parallelIndex)
      try {
        await server.start()
        await provide(server)
      } finally {
        await server.dispose()
      }
    },
    { scope: 'worker', auto: true },
  ],

  baseURL: ({ server }, provide) => provide(server.url),

  signIn: async ({ browser, server }, provide, testInfo) => {
    const open: Browser[] = []
    await provide(async (name) => {
      const network = new Network()
      const context = await browser.newContext({
        // Without the bypass, browsers never use a proxy for localhost.
        proxy: { server: await network.start(), bypass: '<-loopback>' },
        // The tests' Dex signs in whoever this names.
        extraHTTPHeaders: { 'X-Remote-User': name },
      })
      const response = await context.request.get('/auth/login')
      expect(response.ok(), `signing ${name} in`).toBe(true)
      const page = await context.newPage()
      open.push({ page, network })
      return { page, network }
    })

    for (const { page, network } of open) {
      await page.context().close()
      network.stop()
    }
    if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach('server.log', { path: server.log, contentType: 'text/plain' })
  },

  openWorkspace: async ({ server, signIn }, provide) => {
    await provide(async (files, ...names) => {
      const workspace = `test-${crypto.randomUUID().slice(0, 8)}`
      const repo = `bmt/${workspace}`
      server.createRemote(repo, files)

      const browsers: Browser[] = []
      for (const name of names) browsers.push(await signIn(name))
      const { request } = browsers[0].page.context()
      await ok(request.post('/api/workspaces', { data: { repo } }))
      const session = new Session(workspace, repo, null)
      return browsers.map((browser, i) => new Person(names[i], browser, session))
    })
  },

  startSession: async ({ openWorkspace }, provide) => {
    await provide(async (files, ...names) => {
      const people = await openWorkspace(files, ...names)
      return people[0].startEditing(people)
    })
  },
})

/** Ticks or unticks a file in the list of changes. */
export async function tick(changes: Locator, path: string) {
  const box = changes.getByRole('checkbox', { name: path, exact: true })
  const wasOn = await box.isChecked()
  // The input itself is hidden under the box that is drawn.
  await box.locator('xpath=ancestor::label').click()
  await expect(box).toBeChecked({ checked: !wasOn })
}

/** Matches a line that says just this. */
export const saying = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

/** Whose cursor is in a line. */
export async function namesIn(line: Locator) {
  const { y, height } = (await line.boundingBox())!
  return line.page().locator('.cm-colleagueRow').evaluateAll(
    (cursors, [top, bottom]) => cursors.filter((cursor) => {
      const box = cursor.getBoundingClientRect()
      return box.top < bottom && box.bottom > top
    }).map((cursor) => cursor.textContent),
    [y, y + height],
  )
}
