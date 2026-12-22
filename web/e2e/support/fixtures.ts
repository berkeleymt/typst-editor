/**
 * People editing together, each in a browser of their own.
 *
 * Everything that depends on how the screens look is in `Person`, so a change
 * to them is a change here and not in every test.
 */
import { type BrowserContext, expect, type Locator, type Page, test as base } from '@playwright/test'

import { Network } from './network.ts'
import { Server } from './server.ts'

export { expect }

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

  private get content() {
    return this.page.locator('.cm-content')
  }

  /** Uses vim keys from the next `open` on. */
  async useVim() {
    await this.page.addInitScript(() => localStorage.setItem('typst-editor:vim', 'on'))
    this.vim = true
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

  /** Moves to another file without loading the page again, so it works offline. */
  async switchTo(path: string) {
    // None if the open file was deleted.
    const before = await this.page.$('.cm-content')
    const isThere = await this.page.evaluate((url) => {
      // A page whose file was renamed goes to the new name by itself.
      if (new URL(url, location.href).searchParams.get('file') === new URL(location.href).searchParams.get('file')) return true
      window.history.pushState({}, '', url)
      return false
    }, this.session.page(path))
    if (!isThere) await before?.waitForElementState('hidden')
    await this.content.waitFor()
  }

  /** The open file's text, without the names shown at other people's cursors. */
  text(): Promise<string> {
    return this.content.evaluate((content) => {
      const copy = content.cloneNode(true) as HTMLElement
      copy.querySelectorAll('.cm-ySelectionCaret').forEach((caret) => caret.remove())
      return [...copy.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\n')
    })
  }

  /** The lines marked as different from the default branch, as `number kind`. */
  markedLines(): Promise<string[]> {
    return this.content.evaluate((content) => {
      const lines = [...content.querySelectorAll('.cm-line')].map((line) => line.getBoundingClientRect())
      return [...document.querySelectorAll('.cm-changeGutter .cm-change')].map((mark) => {
        const { top, bottom } = mark.parentElement!.getBoundingClientRect()
        const line = lines.findIndex((box) => box.top < (top + bottom) / 2 && box.bottom > (top + bottom) / 2)
        return `${line + 1} ${mark.classList[1].replace('cm-change-', '')}`
      })
    })
  }

  /** Clicks the nth mark in the gutter, counting from 1. */
  async clickMark(n: number) {
    await this.page.locator('.cm-changeGutter .cm-change').nth(n - 1).click()
  }

  /** What an opened change shows was there before, and the new lines it points out. */
  openedChange(): Promise<{ before: string[]; after: string[] }> {
    return this.content.evaluate((content) => {
      const copy = content.cloneNode(true) as HTMLElement
      copy.querySelectorAll('.cm-ySelectionCaret').forEach((caret) => caret.remove())
      const texts = (selector: string) => [...copy.querySelectorAll(selector)].map((line) => line.textContent)
      return { before: texts('.cm-oldLine'), after: texts('.cm-newLine') }
    })
  }

  /** Puts the cursor at the end of a line, counting from 1. */
  async goToEndOf(line: number) {
    await this.content.locator('.cm-line').nth(line - 1).click()
    await this.page.keyboard.press('End')
  }

  /** Types at the end of a line, one key at a time. */
  async typeAtEndOf(line: number, text: string) {
    await this.goToEndOf(line)
    if (this.vim) await this.page.keyboard.press('A')
    await this.type(text)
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
    await this.page.getByText('Offline').waitFor({ timeout })
  }

  /** Signs out as another tab would, leaving this page as it is. */
  async signOutElsewhere() {
    const response = await this.context.request.post('/auth/logout')
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** Waits until the page says that everything typed here is saved. */
  async seesSaved() {
    await this.page.getByText('Saved', { exact: true }).waitFor()
  }

  /** Commits these files to the default branch, or every changed file if none are named, in the sidebar. */
  async commit(message: string, ...paths: string[]) {
    if (!this.page.url().includes(`${this.session.workspacePage}?`)) await this.page.goto(this.session.link())
    await this.page.getByRole('button', { name: /^Commit/ }).click()
    const panel = this.page.getByRole('region', { name: 'Changes', exact: true })
    // What was just typed or changed through the API can take a moment to be saved and to reach the page.
    const [id] = await this.sessionIds()
    await expect(async () => {
      const { changes, settled } = await (await this.context.request.get(`${this.session.workspaceApi}/sessions/${id}`)).json()
      const { size } = new Set([...changes.map((change: { path: string }) => change.path), ...settled])
      expect(size).toBeGreaterThan(0)
      await expect(panel.getByRole('button', { name: `Commit ${size} ${size === 1 ? 'file' : 'files'} to main`, exact: true })).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 20_000 })
    await panel.getByLabel('What changed').fill(message)
    if (paths.length > 0) {
      await tick(panel, 'All files')
      for (const path of paths) await tick(panel, path)
    }
    await panel.getByRole('button', { name: /^Commit \d+ files? to main$/ }).click()
    await expect(this.page.getByText('Committed to main').last()).toBeVisible()
    await this.page.getByRole('radiogroup', { name: 'Sidebar' }).getByText('Files', { exact: true }).click()
  }

  /** Commits every change through the API, and gives null when the default branch already has all of it. */
  async commitIfChanged(message: string): Promise<string | null> {
    const response = await this.context.request.post(`${this.session.api}/commit`, { data: { message } })
    expect(response.ok(), await response.text()).toBe(true)
    return (await response.json()).commit
  }

  /** Waits until the file conflicts with main, and keeps one side. */
  async settle(path: string, keep: 'mine' | 'theirs') {
    const { request } = this.context
    await expect
      .poll(async () => {
        const session = await (await request.get(this.session.api)).json()
        return session.conflicts.map((conflict: { path: string }) => conflict.path)
      })
      .toContain(path)
    const response = await request.post(`${this.session.api}/resolve`, { data: { path, keep } })
    expect(response.ok(), await response.text()).toBe(true)
  }

  async delete(path: string) {
    const response = await this.context.request.delete(`${this.session.api}/files/${path}`)
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** Replaces the whole file through the API, as an upload does. */
  async replace(path: string, content: string | Buffer) {
    const response = await this.context.request.put(`${this.session.api}/files/${path}`, { data: content })
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** Discards the session through the API, so that nobody is editing the workspace. */
  async discardSession() {
    const response = await this.context.request.delete(this.session.api)
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** The workspace's open sessions. */
  async sessionIds(): Promise<string[]> {
    const response = await this.context.request.get(this.session.workspaceApi)
    expect(response.ok(), await response.text()).toBe(true)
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
    const response = await this.context.request.post(`${this.session.api}/rename`, { data: { from, to } })
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** Drops the session's changes to a file, whoever made them. */
  async discard(path: string) {
    const response = await this.context.request.post(`${this.session.api}/discard`, { data: { path } })
    expect(response.ok(), await response.text()).toBe(true)
  }

  async remove(path: string) {
    const response = await this.context.request.delete(`${this.session.api}/files/${path}`)
    expect(response.ok(), await response.text()).toBe(true)
  }

  /** The file as the server has saved it to the session's git ref. */
  async savedText(path: string): Promise<string> {
    const response = await this.context.request.get(`${this.session.api}/files/${path}`)
    expect(response.ok(), await response.text()).toBe(true)
    return response.text()
  }

  /** Texts this browser kept because their file went away before they could be sent. */
  keptTexts(): Promise<{ path: string; text: string }[]> {
    return this.page.evaluate(() => {
      const key = Object.keys(localStorage).find((key) => key.startsWith('typst-editor:kept:'))
      const kept: { path: string; text: string }[] = JSON.parse((key && localStorage.getItem(key)) || '[]')
      return kept.map(({ path, text }) => ({ path, text }))
    })
  }
}

export class Session {
  readonly api: string
  readonly workspaceApi: string
  readonly repo: string
  private readonly id: string
  readonly workspace: string
  /** The workspace's own page. */
  readonly workspacePage: string

  constructor(workspace: string, repo: string, id: string) {
    this.repo = repo
    this.workspace = workspace
    this.workspaceApi = `/api/w/${workspace}`
    this.api = `${this.workspaceApi}/sessions/${id}`
    this.id = id
    this.workspacePage = `/w/${workspace}`
  }

  /** The workspace with this file open, for reading or editing as before. */
  page(file: string) {
    return `${this.workspacePage}?file=${encodeURIComponent(file)}`
  }

  /** Opens the workspace, and the file if named, for editing, whatever this browser did before. */
  link(file?: string) {
    return `${this.workspacePage}/s/${this.id}${file ? `?file=${encodeURIComponent(file)}` : ''}`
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
  /** Signs these people in to one new session on a new repository with these files. */
  startSession: (files: Record<string, string>, ...names: string[]) => Promise<Person[]>
}

export const test = base.extend<Fixtures, { server: Server }>({
  server: [
    // oxlint-disable-next-line no-empty-pattern
    async ({}, provide) => {
      const server = new Server()
      try {
        await server.start()
        await provide(server)
      } finally {
        await server.dispose()
      }
    },
    { scope: 'worker', auto: true },
  ],

  signIn: async ({ browser, server }, provide, testInfo) => {
    const open: (Browser & { name: string })[] = []
    await provide(async (name) => {
      const network = new Network()
      const context = await browser.newContext({
        // Without the bypass, browsers never use a proxy for localhost.
        proxy: { server: await network.start(), bypass: '<-loopback>' },
        // The tests' Dex signs in whoever this names.
        extraHTTPHeaders: { 'X-Remote-User': name },
        recordVideo: { dir: testInfo.outputPath('videos') },
      })
      const response = await context.request.get('/auth/login')
      expect(response.ok(), `signing ${name} in`).toBe(true)
      const page = await context.newPage()
      open.push({ name, page, network })
      return { page, network }
    })

    const failed = testInfo.status !== testInfo.expectedStatus
    for (const { name, page, network } of open) {
      await page.context().close()
      network.stop()
      if (failed) await testInfo.attach(`${name}'s browser`, { path: await page.video()!.path() })
      else await page.video()!.delete()
    }
    if (failed) await testInfo.attach('server.log', { path: server.log, contentType: 'text/plain' })
  },

  startSession: async ({ server, signIn }, provide) => {
    await provide(async (files, ...names) => {
      const workspace = `test-${crypto.randomUUID().slice(0, 8)}`
      const repo = `bmt/${workspace}`
      server.createRemote(repo, files)

      const browsers: Browser[] = []
      for (const name of names) browsers.push(await signIn(name))
      const { request } = browsers[0].page.context()
      const created = await request.post('/api/workspaces', { data: { repo } })
      expect(created.ok(), await created.text()).toBe(true)
      const started = await request.post(`/api/w/${workspace}/sessions`, { data: {} })
      expect(started.ok(), await started.text()).toBe(true)

      const session = new Session(workspace, repo, (await started.json()).id)
      return browsers.map((browser, i) => new Person(names[i], browser, session))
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
