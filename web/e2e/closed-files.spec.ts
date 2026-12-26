/** Files that are closed where several are one text: in the uncommitted changes, a commit, and search results. */
import type { Page } from '@playwright/test'

import { canType, expect, type Person, test } from './support/fixtures.ts'

const FILES = { 'a.typ': 'Walrus a1\na2', 'b.typ': '= Walrus b1\nb2', 'c.typ': 'Walrus c1\nc2' }

const active = (page: Page) => page.locator('.cm-activeLine')
const closed = (page: Page) => page.locator('.cm-diff-file')
const line = (page: Page, text: string) => page.locator('.cm-line').filter({ hasText: text })
const row = (page: Page, path: string) => page.locator('.cm-diff-row, .cm-diff-file').filter({ hasText: path }).first()

const views = {
  'uncommitted changes': async ({ page, session }: Person) => {
    for (const [path, data] of Object.entries(FILES)) expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
    await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
    await expect.poll(() => canType(page)).toBe(true)
  },
  'a commit': async (alice: Person) => {
    const { page, session } = alice
    for (const [path, data] of Object.entries(FILES)) await alice.replace(path, data)
    await alice.commit('Change three files')
    const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
    await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  },
  'search results': async (alice: Person) => {
    const { page, session } = alice
    for (const [path, data] of Object.entries(FILES)) await alice.replace(path, data)
    await alice.open('a.typ')
    await page.goto(`${session.workspacePage}?search=Walrus`)
    await expect.poll(() => canType(page)).toBe(true)
  },
}

for (const [name, show] of Object.entries(views)) {
  test(`vim keys stop on closed files, and open and close them, in ${name}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
    const { page } = alice
    await alice.useVim()
    await alice.open('a.typ')
    await show(alice)
    const press = (keys: string) => page.keyboard.type(keys)

    await line(page, 'b2').click()
    // The section first, then the file around it.
    await press('zc')
    await expect(active(page)).toContainText('Walrus b1')
    await expect(closed(page)).toHaveCount(0)
    await press('zc')
    await expect(active(page)).toContainText('b.typ')
    await expect(closed(page)).toHaveCount(1)

    await press('j')
    await expect(active(page)).toContainText('Walrus c1')
    await press('kk')
    await expect(active(page)).toContainText('a2')
    await press('j')
    await expect(active(page)).toContainText('b.typ')
    await press('zo')
    await expect(active(page)).toContainText('Walrus b1')
    // The section in it is still folded.
    await expect(line(page, 'b2')).toHaveCount(0)
    await press('zo')
    await expect(line(page, 'b2')).toBeVisible()
    // An open file's row is no line.
    await press('k')
    await expect(active(page)).toContainText('a2')

    await press('zM')
    await expect(closed(page)).toHaveCount(3)
    await expect(active(page)).toContainText('a.typ')
    await press('jj')
    await expect(active(page)).toContainText('c.typ')
    await page.keyboard.press('Enter')
    await expect(active(page)).toContainText('Walrus c1')
    await expect(closed(page)).toHaveCount(2)
    await press('zR')
    await expect(closed(page)).toHaveCount(0)
    await expect(line(page, 'b2')).toBeVisible()

    await press('/2')
    await page.keyboard.press('Enter')
    await expect(page.locator('.cm-searchMatch')).toHaveCount(3)
    await press(':noh')
    await page.keyboard.press('Enter')
    await expect(page.locator('.cm-searchMatch')).toHaveCount(0)
    await line(page, 'Walrus c1').click()

    await line(page, 'c2').click()
    await press('za')
    await expect(active(page)).toContainText('c.typ')
    await press('gf')
    await expect(page.getByRole('tab', { name: 'c.typ', selected: true })).toBeVisible()
  })

  test(`a file stays in place when it is opened or closed in ${name}`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
    const { page } = alice
    await alice.open('a.typ')
    await show(alice)
    const top = async () => (await row(page, 'b.typ').boundingBox())!.y
    await expect(line(page, 'b2')).toBeVisible()
    const before = await top()
    await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
    await expect(closed(page)).toHaveText(/b\.typ/)
    await expect(active(page)).toContainText('b.typ')
    expect(await top()).toBeCloseTo(before, 0)
    await page.keyboard.press('ArrowDown')
    await expect(active(page)).toContainText('Walrus c1')
    await page.keyboard.press('ArrowUp')
    await expect(active(page)).toContainText('b.typ')
    await closed(page).click({ position: { x: 20, y: 8 } })
    await expect(closed(page)).toHaveCount(0)
    await expect(active(page)).toContainText('Walrus b1')
    expect(await top()).toBeCloseTo(before, 0)
  })
}

test('a closed file is not changed by typing, and opens to replace or undo in it', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['search results'](alice)
  await line(page, 'Walrus b1').click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expect.poll(() => alice.savedText('b.typ')).toBe('= Walrus b1!\nb2')
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed(page)).toHaveCount(1)
  await page.keyboard.type('x')
  await expect(page.getByText('Open this file to change it')).toBeVisible()
  // Its path isn't found.
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('b')
  await expect(page.locator('.cm-searchMatch')).toHaveCount(0)
  await page.keyboard.press('Backspace')
  await page.keyboard.type('Walrus')
  await expect(page.locator('.cm-searchMatch')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => alice.savedText('b.typ')).toBe(FILES['b.typ'])
  await expect(closed(page)).toHaveCount(0)
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await page.getByRole('textbox', { name: 'Replace with' }).fill('Seal')
  await page.getByRole('button', { name: 'Replace all' }).click()
  for (const path of Object.keys(FILES)) await expect.poll(() => alice.savedText(path)).toContain('Seal')
})

test('finding goes past closed files, also over several lines and with vim keys', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  const matches = page.locator('.cm-searchMatch')
  await line(page, 'Walrus b1').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('a2\\n= Walrus')
  await expect(matches).not.toHaveCount(0)
  await page.keyboard.press('Escape')
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed(page)).toHaveCount(1)
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('a2')
  await expect(matches).toHaveCount(1)
  await page.keyboard.type('\\n\\n')
  await expect(matches).toHaveCount(0)
  await page.keyboard.press('Escape')

  await alice.toggleVim()
  await line(page, 'Walrus a1').click()
  await page.keyboard.type('/^\\S*$')
  await page.keyboard.press('Enter')
  await expect(active(page)).toHaveText('a2')
  await page.keyboard.type('n')
  await expect(active(page)).toHaveText('c2')
  await page.keyboard.type('N')
  await expect(active(page)).toHaveText('a2')
  await page.keyboard.type(':%s/^\\S*$/x/')
  await page.keyboard.press('Enter')
  await expect(page.getByText('2 substitutions on 2 lines')).toBeVisible()
  await expect.poll(() => alice.savedText('c.typ')).toBe('Walrus c1\nx')
  expect(await alice.savedText('b.typ')).toBe(FILES['b.typ'])
})

test('a closed file at the top is there again when the tab is', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await alice.fileRow('a.typ').dblclick()
  await views['a commit'](alice)
  await line(page, 'b2').click()
  await page.keyboard.type('zczczM')
  await expect(closed(page)).toHaveCount(3)
  const fromTop = async () => (await row(page, 'b.typ').boundingBox())!.y - (await page.locator('.cm-scroller').first().boundingBox())!.y
  await page.locator('.cm-scroller').first().evaluate((dom) => dom.scrollTo(0, dom.querySelectorAll('.cm-diff-file')[1].getBoundingClientRect().top - dom.getBoundingClientRect().top))
  await expect.poll(fromTop).toBeCloseTo(0, 0)
  await page.getByRole('tab', { name: 'a.typ' }).click()
  await expect(closed(page)).toHaveCount(0)
  await page.getByRole('tab', { name: /Change three files/ }).click()
  await expect(closed(page)).toHaveCount(3)
  await expect.poll(fromTop).toBeCloseTo(0, 0)
  // Also the section that was folded in it.
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(line(page, 'Walrus b1')).toBeVisible()
  await expect(line(page, 'b2')).toHaveCount(0)
})

test('a commit shows a steady cursor without vim keys, and added lines stay green under it', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['a commit'](alice)
  const green = () => line(page, 'a2').evaluate((dom) => getComputedStyle(dom).backgroundImage)
  const before = await green()
  expect(before).toContain('gradient')
  await line(page, 'a2').click()
  await expect(active(page)).toHaveText('a2')
  expect(await green()).toBe(before)
  // It has no width of its own, so it never counts as visible.
  await expect(page.locator('.cm-cursor-primary')).toHaveCSS('display', 'block')
  expect(await page.locator('.cm-cursorLayer').first().evaluate((dom) => getComputedStyle(dom).animationName)).toBe('none')

  // Below everything is the end of the last file, or its row if it is closed.
  const below = async () => {
    const area = (await page.locator('.cm-scroller').last().boundingBox())!
    await page.mouse.click(area.x + area.width / 2, area.y + area.height - 60)
  }
  await below()
  await expect(active(page)).toHaveText('c2')
  await row(page, 'c.typ').click({ position: { x: 90, y: 8 } })
  await line(page, 'a2').click()
  await below()
  await expect(active(page)).toContainText('c.typ')
  await expect(closed(page)).toHaveCount(1)

  // Any part of a row opens it, and headings fold from beside them.
  await closed(page).getByRole('img', { name: /added/ }).click()
  await expect(closed(page)).toHaveCount(0)
  await line(page, 'b2').click()
  await page.locator('.cm-foldGutter span[title="Fold line"]').click()
  await expect(line(page, 'b2')).toHaveCount(0)
  await expect(active(page)).toContainText('Walrus b1')

  // It is still folded after another tab was shown.
  await page.getByRole('link', { name: 'Open file c.typ' }).click()
  await expect(page.getByRole('tab', { name: 'c.typ', selected: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Change three files' }).click()
  await expect(line(page, 'Walrus b1')).toBeVisible()
  await expect(line(page, 'b2')).toHaveCount(0)

  // An open file closes with the keyboard too.
  await page.getByRole('button', { name: 'c.typ', exact: true, expanded: true }).last().focus()
  await page.keyboard.press('Enter')
  await expect(closed(page)).toHaveText(/c\.typ/)
})

test('zR also unfolds the files it loads', async ({ startSession }) => {
  const text = (last: string) => [...Array.from({ length: 40 }, (_, i) => `line ${i + 1}`), last].join('\n')
  const [alice] = await startSession({ 'a.typ': 'one', 'b.typ': text('old') }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await alice.replace('a.typ', 'two')
  await alice.replace('b.typ', text('new'))
  await alice.commit('Change both files')
  await page.getByRole('button', { name: 'File history' }).click()
  await page.getByRole('row', { name: 'Change both files' }).click()
  await page.getByRole('link', { name: 'Open changes' }).click()
  await expect(closed(page)).toHaveText(/b\.typ/)
  await line(page, 'two').click()
  await page.keyboard.type('zR')
  await expect(closed(page)).toHaveCount(0)
  await expect(line(page, 'line 20')).toBeVisible()
})

test('the last file, closed from the row that stays at the top, stays there, and is as high as before', async ({ startSession }) => {
  const long = (name: string) => Array.from({ length: 120 }, (_, i) => `${name}${i + 1}`).join('\n')
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page, session } = alice
  await alice.open('a.typ')
  for (const [path, name] of [['a.typ', 'a'], ['b.typ', 'b']]) await alice.replace(path, long(name))
  await alice.commit('Change two files')
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  await expect(line(page, 'a10').first()).toBeVisible()
  const area = page.locator('.cm-scroller').last()
  await expect(async () => {
    await area.evaluate((scroller) => scroller.scrollTo(0, 24 * 200))
    await expect(line(page, 'b80')).toBeVisible({ timeout: 1000 })
  }).toPass()
  const { x, y } = (await area.boundingBox())!
  const height = (await page.locator('.cm-diff-row').first().boundingBox())!.height
  await page.mouse.click(x + 300, y + 10)
  await expect(closed(page)).toHaveText(/b\.typ/)
  await expect.poll(async () => (await closed(page).boundingBox())!.y).toBeCloseTo(y, 0)
  expect((await closed(page).boundingBox())!.height).toBe(height)
})

test("a file's name is in line with the text, and stays where it is when it opens", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '', 'chapters/one.typ': '' }, 'Alice')
  const { page, session } = alice
  await alice.open('main.typ')
  await alice.replace('chapters/one.typ', 'One')
  await alice.commit('Change a file')
  const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
  await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  await expect(line(page, 'One')).toBeVisible()
  const places = async () => {
    const at = async (text: string) => (await row(page, 'one.typ').getByText(text, { exact: true }).boundingBox())!
    const [name, folder] = [await at('one.typ'), await at('chapters')]
    return [name.x, name.y, folder.x, folder.y].map(Math.round)
  }
  const open = await places()
  const text = await line(page, 'One').evaluate((dom) => {
    const range = document.createRange()
    range.selectNodeContents(dom)
    return range.getBoundingClientRect().x
  })
  expect(open[0]).toBe(Math.round(text))
  await row(page, 'one.typ').click()
  await expect(closed(page)).toHaveCount(1)
  expect(await places()).toEqual(open)
})

test('a closed file is as a closed fold to vim', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'first line\nsecond line', 'b.typ': 'closed', 'c.typ': 'third line\nfourth line' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'closed').click()
  await page.keyboard.type('zc')
  const isOnBar = async () => {
    await expect(active(page)).toContainText('b.typ')
    await expect(page.locator('.cm-fat-cursor').filter({ visible: true })).toHaveCount(0)
  }
  const isAt = async (text: string, letter: string) => {
    await expect(active(page)).toHaveText(text)
    await expect(page.locator('.cm-fat-cursor')).toHaveText(letter)
  }
  await isOnBar()
  for (const key of ['0', '$', '^', 'w', 'b', 'h', '3w']) {
    await page.keyboard.type(key)
    await isOnBar()
  }

  // Up and down keep the column.
  await line(page, 'second line').click()
  await page.keyboard.type('0fdj')
  await isOnBar()
  await page.keyboard.type('j')
  await isAt('third line', ' ')
  await page.keyboard.type('k$hwk')
  await isAt('second line', 'd')

  await page.keyboard.type('jl')
  await expect(active(page)).toHaveText('closed')
  await page.keyboard.type('zck')

  const selected = page.locator('.cm-diff-selected')
  await page.keyboard.type('v')
  await expect(selected).toHaveCount(0)
  await page.keyboard.type('j')
  await expect(selected).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(selected).toHaveCount(0)

  // What is in it is never changed from outside.
  await line(page, 'second line').click()
  await page.keyboard.type('jdd')
  await expect(closed(page)).toHaveCount(1)
  await expect(active(page)).toContainText('b.typ')
  await line(page, 'second line').click()
  await page.keyboard.type('Vjjd')
  await expect.poll(() => alice.savedText('a.typ')).not.toContain('second')
  await expect.poll(() => alice.savedText('c.typ')).not.toContain('third')
  expect(await alice.savedText('b.typ')).toBe('closed')
  await expect(closed(page)).toHaveCount(1)
  await page.keyboard.type('u')
  await expect(line(page, 'second line')).toBeVisible()
  await expect(line(page, 'third line')).toBeVisible()
  await expect(closed(page)).toHaveCount(1)

  await alice.toggleVim()
  await line(page, 'second line').click()
  await page.keyboard.press('ArrowDown')
  await expect(active(page)).toContainText('b.typ')
  await expect(page.locator('.cm-cursor-primary')).toHaveCSS('visibility', 'hidden')
  await page.keyboard.press('ArrowRight')
  await expect(active(page)).toHaveText('third line')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowLeft')
  await expect(active(page)).toHaveText('second line')

  await alice.toggleVim()
  await line(page, 'second line').click()
  await page.keyboard.type('jg ')
  await expect(page.getByRole('tab', { name: 'b.typ', selected: true })).toBeVisible()
})

const BEFORE = { 'a.typ': 'Walrus a1\na2\na3\na4\n', 'b.typ': 'b1\nWalrus b2\nb3\n', 'c.typ': 'Walrus c1\nc2\n' }
const AFTER = { 'a.typ': 'Walrus a1\na2!\na3\na4!\n', 'b.typ': 'b1\nWalrus b2!\nb3\n', 'c.typ': 'Walrus c1\nc2\nc3\n' }

const changed = {
  'uncommitted changes': async ({ page, session }: Person) => {
    for (const [path, data] of Object.entries(AFTER)) expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
    await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
    await expect.poll(() => canType(page)).toBe(true)
  },
  'a commit': async (alice: Person) => {
    const { page, session } = alice
    for (const [path, data] of Object.entries(AFTER)) await alice.replace(path, data)
    await alice.commit('Change three files')
    const { entries } = await (await page.request.get(`${session.workspaceApi}/log?limit=1`)).json()
    await page.goto(`${session.workspacePage}?commit=${entries[0].id}`)
  },
}

for (const [name, show] of Object.entries(changed)) {
  test(`]c and [c go through the changes of every file, and stop once on a closed one, in ${name}`, async ({ startSession }) => {
    const [alice] = await startSession(BEFORE, 'Alice')
    const { page } = alice
    await alice.useVim()
    await alice.open('a.typ')
    await show(alice)
    const goes = async (keys: string, to: string) => {
      await page.keyboard.type(keys)
      await expect(active(page)).toHaveText(to)
    }
    await expect(line(page, 'c3')).toBeVisible()
    await line(page, 'Walrus a1').click()

    // Where a line was replaced, the change starts with the old one.
    await goes(']c', 'a2')
    await goes(']c', 'a4')
    await goes(']c', 'Walrus b2')
    await goes(']c', 'c3')
    await goes(']c', 'a2')
    await goes('[c', 'c3')
    await goes('[c', 'Walrus b2')
    await goes('gg3]c', 'Walrus b2')

    await page.keyboard.type('zc')
    await expect(closed(page)).toHaveCount(1)
    await expect(active(page)).toContainText('b.typ')
    await goes('[c', 'a4')
    await page.keyboard.type(']c')
    await expect(active(page)).toContainText('b.typ')
    await goes(']c', 'c3')
    await page.keyboard.type('[c')
    await expect(active(page)).toContainText('b.typ')
    await expect(closed(page)).toHaveCount(1)
    await page.keyboard.type('zo')
    await expect(closed(page)).toHaveCount(0)
    await goes(']c', 'Walrus b2')
  })
}

test(']c passes a closed file that was changed back', async ({ startSession }) => {
  const [alice] = await startSession(BEFORE, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await changed['uncommitted changes'](alice)
  await line(page, 'Walrus b2!').click()
  await page.keyboard.type('$x')
  await expect.poll(() => alice.savedText('b.typ')).toBe(BEFORE['b.typ'])
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  await expect(active(page)).toContainText('b.typ')
  await page.keyboard.type('gg3]c')
  await expect(active(page)).toHaveText('c3')
  await page.keyboard.type('[c')
  await expect(active(page)).toHaveText('a4')
})

test('an operator with ]c to or from a closed file leaves that file as it is', async ({ startSession }) => {
  const [alice] = await startSession(BEFORE, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await changed['uncommitted changes'](alice)
  await line(page, 'Walrus b2!').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'a4!').click()
  await page.keyboard.type('0d]c')
  await expect.poll(() => alice.savedText('a.typ')).toBe('Walrus a1\na2!\na3\n')
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'a3').click()
  await page.keyboard.type(']c]c')
  await expect(active(page)).toContainText('b.typ')
  await page.keyboard.type('d]c')
  await expect.poll(() => alice.savedText('c.typ')).toBe('c3\n')
  await expect(closed(page)).toHaveCount(1)
  expect(await alice.savedText('b.typ')).toBe(AFTER['b.typ'])
})

test(']c does nothing in search results, also on a closed file', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await views['search results'](alice)
  await line(page, 'Walrus b1').click()
  await page.keyboard.type('zM')
  await expect(closed(page)).toHaveCount(3)
  await expect(active(page)).toContainText('b.typ')
  await page.keyboard.type(']c')
  await page.keyboard.type('j')
  await expect(active(page)).toContainText('c.typ')
})

test('macros, finding and shift clicks go by what a closed file shows', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'aa1\naa2', 'b.typ': 'bb1\nbb2\nbb3', 'c.typ': 'cc1\nx\ncc3' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await expect.poll(() => canType(page)).toBe(true)
  await line(page, 'bb1').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'aa2').click()
  await page.keyboard.type('qqjljddq')
  await expect.poll(() => alice.savedText('b.typ')).toBe('bb1\nbb3')
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'aa2').click()
  await page.keyboard.type('@q')
  await expect.poll(() => alice.savedText('b.typ')).not.toContain('bb3')
  expect(await alice.savedText('c.typ')).toBe(files['c.typ'])
  await line(page, 'bb1').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)

  await alice.toggleVim()
  await line(page, 'aa2').click()
  await page.keyboard.press('Home')
  await row(page, 'b.typ').click({ modifiers: ['Shift'], position: { x: 200, y: 16 } })
  await expect(closed(page)).toHaveCount(1)
  await expect(page.locator('.cm-diff-selected')).toHaveCount(1)

  await line(page, 'aa1').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('checkbox', { name: 'regexp' }).check()
  await page.getByRole('textbox', { name: 'Find', exact: true }).focus()
  await page.keyboard.type('^.$')
  await page.keyboard.press('Enter')
  await expect(page.locator('.cm-searchMatch-selected')).toHaveText('x')
})

test('changing lines across a closed file leaves the cursor in the text above it', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'first\nsecond\n', 'b.typ': 'shut\n', 'c.typ': 'third\nfourth\n' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'shut').click()
  await page.keyboard.type('zc')

  const isBack = async () => {
    for (const [path, text] of Object.entries(files)) await expect.poll(() => alice.savedText(path)).toBe(text)
  }
  // What is typed in one file is a step after the change in both.
  const cases = [
    { keys: 'Vjjjc', c: 'fourth\n', undo: 'uu' },
    { keys: 'Vjjc', c: files['c.typ'], undo: 'u' },
    { keys: 'Vjjjjc', c: '', undo: 'uu' },
  ]
  for (const { keys, c, undo } of cases) {
    await line(page, 'second').click()
    await page.keyboard.type(`${keys}new`)
    await expect.poll(() => alice.savedText('a.typ')).toBe('first\nnew')
    await expect.poll(() => alice.savedText('c.typ')).toBe(c)
    expect(await alice.savedText('b.typ')).toBe(files['b.typ'])
    await page.keyboard.press('Escape')
    await page.keyboard.type(undo)
    await isBack()
  }

  await alice.toggleVim()
  await line(page, 'second').click()
  await page.keyboard.press('Home')
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'End']) await page.keyboard.press(`Shift+${key}`)
  await page.keyboard.press('Backspace')
  await page.keyboard.type('new')
  await expect.poll(() => alice.savedText('a.typ')).toBe('first\nnew')
  await expect.poll(() => alice.savedText('c.typ')).toBe('fourth\n')
  expect(await alice.savedText('b.typ')).toBe(files['b.typ'])
})

test('deleting across a closed file leaves an empty last line that is not selected', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'first\nsecond\n', 'b.typ': 'shut\n', 'c.typ': 'third\n\n' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'shut').click()
  await page.keyboard.type('zc')
  await alice.toggleVim()
  await line(page, 'second').click()
  await page.keyboard.press('Home')
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'End']) await page.keyboard.press(`Shift+${key}`)
  await page.keyboard.press('Backspace')
  await expect.poll(() => alice.savedText('c.typ')).toBe('\n')
  expect(await alice.savedText('b.typ')).toBe(files['b.typ'])
})

test('O and o on a closed file leave the file above as it is, with typing refused', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed(page)).toHaveCount(1)
  for (const keys of ['O', '2O', 'o']) {
    await line(page, 'a2').click()
    await page.keyboard.type(`j${keys}`)
    await expect(page.getByText('Open this file to change it')).toBeVisible()
    await expect(page.getByText('INSERT')).toBeVisible()
    await page.keyboard.type('new')
    await page.keyboard.press('Escape')
    await expect(page.getByText('NORMAL')).toBeVisible()
    await expect(active(page)).toContainText('b.typ')
  }
  // Also with a cursor in the text above, where the next file has none.
  await line(page, 'a2').click()
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown')
  await expect(page.locator('.cm-activeLine')).toHaveCount(2)
  await page.locator('.cm-content').evaluate((dom) => {
    const { view } = (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile
    const { selection } = view.state
    view.dispatch({ selection: (selection.constructor as typeof import('@codemirror/state').EditorSelection).create(selection.ranges, 1) })
  })
  await page.keyboard.type('Onew')
  await page.keyboard.press('Escape')
  await expect(active(page)).toContainText('b.typ')
  // Saved after anything the keys above did.
  await page.keyboard.type('kA!')
  await expect.poll(() => alice.savedText('a.typ')).toBe(`${FILES['a.typ']}!`)
  expect(await alice.savedText('b.typ')).toBe(FILES['b.typ'])
  expect(await alice.savedText('c.typ')).toBe(FILES['c.typ'])
})

test('a selection into the next file leaves its bar as it is', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  const name = row(page, 'b.typ').getByText('b.typ')
  await line(page, 'Walrus a1').click()
  const before = await name.screenshot()
  await page.keyboard.press('Home')
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowDown')
  await expect(active(page)).toContainText('b2')
  expect(await name.screenshot()).toEqual(before)
})

test('a macro that plays O on a closed file leaves the file above as it is', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'a2').click()
  await page.keyboard.type('qqOnew')
  await page.keyboard.press('Escape')
  await page.keyboard.type('jA!')
  await page.keyboard.press('Escape')
  await page.keyboard.type('q')
  const above = 'Walrus a1\nnew\na2!'
  await expect.poll(() => alice.savedText('a.typ')).toBe(above)
  await page.keyboard.type('j@q')
  // What it types after that still goes where it should.
  await expect.poll(() => alice.savedText('c.typ')).toBe('Walrus c1!\nc2')
  expect(await alice.savedText('a.typ')).toBe(above)
  expect(await alice.savedText('b.typ')).toBe(FILES['b.typ'])
  await expect(page.getByText('NORMAL')).toBeVisible()
})

test('copying lines down to a closed file at the end keeps an empty one, and dragging takes one selection', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'one\ntwo\n\n', 'b.typ': 'shut\n' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'shut').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'two').click()
  await page.keyboard.type('Vjjjy')
  await line(page, 'one').click()
  await page.keyboard.type('P')
  await expect.poll(() => alice.savedText('a.typ')).toBe('two\n\n\none\ntwo\n\n')
  await page.keyboard.type('u')
  await expect.poll(() => alice.savedText('a.typ')).toBe(files['a.typ'])

  await alice.toggleVim()
  await line(page, 'one').dblclick()
  await line(page, 'two').dblclick({ modifiers: ['ControlOrMeta'] })
  const dragged = await page.locator('.cm-content').evaluate((dom) => {
    const dataTransfer = new DataTransfer()
    dom.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }))
    return dataTransfer.getData('Text')
  })
  expect(dragged).toBe('two')
})

test('lines copied with a cursor on a closed file too are pasted one at each cursor', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  await row(page, 'b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed(page)).toHaveCount(1)
  await line(page, 'Walrus a1').click()
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown')
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown')
  await expect(page.locator('.cm-activeLine')).toHaveCount(3)
  await page.keyboard.press('ControlOrMeta+c')
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(() => alice.savedText('a.typ')).toBe('Walrus a1\nWalrus a1\na2\na2')
  expect(await alice.savedText('b.typ')).toBe(FILES['b.typ'])
})

test('no command that is used on or across a closed file changes the text beside it', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'first\nsecond\n', 'b.typ': 'shut\n', 'c.typ': '  third (x)\n\nlast\n' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'shut').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)
  const onIt = 'dw de db dd d$ D x X 5x s S cc cw C J gJ yyp yyP r! ~ g~w guu gUU >> << == diw daw di( dib ylp ytxp ianew ea Vd Vc vd vc vx Vy vyp <C-v>d <C-v>Inew'.split(' ')
  const shown = () => page.locator('.cm-content').evaluate((dom) => (dom as unknown as { cmTile: { view: import('@codemirror/view').EditorView } }).cmTile.view.state.doc.toString())
  const before = await shown()
  for (const keys of onIt) {
    await line(page, 'second').click()
    await page.keyboard.type('jj')
    await expect(active(page)).toContainText('b.typ')
    for (const key of keys.match(/<C-v>|./g)!) await (key === '<C-v>' ? page.keyboard.press('Control+v') : page.keyboard.type(key))
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    const after = await shown()
    expect.soft(after, keys).toBe(before)
    if (after !== before) await page.keyboard.type('uuuu')
    await expect(closed(page)).toHaveCount(1)
  }
  for (const [path, text] of Object.entries(files)) expect(await alice.savedText(path)).toBe(text)

  // A macro has the keys that did nothing too, and does the same when it is played.
  for (const keys of ['dwj', '3wj', 'd2wj', 'viwj<Esc>', 'v3wj<Esc>', 'vi<Esc><Esc>j', 'di<Esc>j', 'Onew<Esc>j', 'onew<Esc>j']) {
    for (const each of [`qq${keys}q`, '@q']) {
      await line(page, 'second').click()
      await page.keyboard.type('jj')
      for (const key of each.match(/<Esc>|./g)!) await (key === '<Esc>' ? page.keyboard.press('Escape') : page.keyboard.type(key))
      expect.soft(await shown(), `${keys} ${each}`).toBe(before)
      await expect(active(page)).toContainText('third')
    }
  }
  // Enter opens the file from insert mode too, also in a macro.
  for (const each of ['qqi<Enter>q', '@q']) {
    await line(page, 'second').click()
    await page.keyboard.type('jj')
    for (const key of each.match(/<Enter>|./g)!) await (key === '<Enter>' ? page.keyboard.press('Enter') : page.keyboard.type(key))
    await expect(closed(page)).toHaveCount(0)
    await line(page, 'shut').click()
    await page.keyboard.type('zc')
    await expect(closed(page)).toHaveCount(1)
  }
  await expect.poll(shown).toBe(before)
  // Nor is its register used for what comes next.
  await line(page, 'second').click()
  await page.keyboard.type('yyjj"adw')
  await line(page, 'last').click()
  await page.keyboard.type('p')
  await expect.poll(shown).toBe(before.replace('last', 'last\nsecond'))
  await page.keyboard.type('u')
  await expect.poll(shown).toBe(before)

  // From the lines beside it, what they change stays in their own file.
  const beside = [
    { from: 'second', path: 'c.typ', keys: 'dw d2w diw D J gJ dd x 9x cw >>' },
    { from: 'third', path: 'a.typ', keys: '^db 0X diw J dd kJ d0' },
  ]
  for (const { from, path, keys } of beside) {
    const other = path === 'c.typ' ? (await shown()).slice(before.indexOf('  third')) : before.slice(0, before.indexOf('  third'))
    for (const each of keys.split(' ')) {
      await line(page, from).click()
      await page.keyboard.type(each)
      await page.keyboard.press('Escape')
      const after = await shown()
      expect.soft(path === 'c.typ' ? after.endsWith(other) : after.startsWith(other), `${each} from ${from}: ${after}`).toBe(true)
      if (after !== before) await page.keyboard.type('u')
      await expect.poll(shown).toBe(before)
      await expect(closed(page)).toHaveCount(1)
    }
  }
})

test('undoing in several closed files opens each of them', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await views['uncommitted changes'](alice)
  await line(page, 'a2').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('Walrus')
  await page.getByRole('textbox', { name: 'Replace', exact: true }).fill('Otter')
  await page.getByRole('button', { name: 'replace all' }).click()
  for (const path of Object.keys(FILES)) await expect.poll(() => alice.savedText(path)).toContain('Otter')
  await page.keyboard.press('Escape')
  await alice.toggleVim()
  await line(page, 'a2').click()
  await page.keyboard.type('zM')
  await expect(closed(page)).toHaveCount(3)
  await page.keyboard.type('u')
  await expect(closed(page)).toHaveCount(0)
  for (const [path, text] of Object.entries(FILES)) await expect.poll(() => alice.savedText(path)).toBe(text)
})

test('a closed file has no text to macros, deleting or copying, and its arrow can be shift clicked', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', 'c.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': 'one two three\nsecond\n', 'b.typ': 'shut\n', 'c.typ': 'third line here\n\nlast\n' }
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${alice.session.api}/files/${path}`, { data })).ok()).toBe(true)
  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await line(page, 'shut').click()
  await page.keyboard.type('zc')
  await expect(closed(page)).toHaveCount(1)

  await line(page, 'one two three').click()
  await page.keyboard.type('0qqwdwq')
  await expect.poll(() => alice.savedText('a.typ')).toBe('one three\nsecond\n')
  await page.keyboard.type('u')
  await expect.poll(() => alice.savedText('a.typ')).toBe(files['a.typ'])
  await line(page, 'second').click()
  await page.keyboard.type('jj@q')
  await expect(active(page)).toContainText('b.typ')
  await expect(line(page, 'third line here')).toBeVisible()

  await line(page, 'second').click()
  await page.keyboard.type('Vjjjd')
  await expect.poll(() => alice.savedText('a.typ')).toBe('one two three\n')
  await expect.poll(() => alice.savedText('c.typ')).toBe('\nlast\n')
  await line(page, 'last').click()
  await page.keyboard.type('p')
  await expect.poll(() => alice.savedText('c.typ')).toBe('\nlast\nsecond\n\n\nthird line here\n')

  await alice.toggleVim()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await line(page, 'one two three').click()
  await page.keyboard.press('Home')
  await page.locator('.cm-diff-file').getByRole('button', { name: 'b.typ', exact: true }).click({ modifiers: ['Shift'] })
  await expect(closed(page)).toHaveCount(1)
  await expect(page.locator('.cm-diff-selected')).toHaveCount(1)
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('one two three\n\n')
  await line(page, 'one two three').click()
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown')
  await expect(page.locator('.cm-activeLine')).toHaveCount(2)
  await page.keyboard.press('ControlOrMeta+x')
  await expect.poll(() => alice.savedText('a.typ')).not.toContain('one')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('one two three\n')
  expect(await alice.savedText('b.typ')).toBe(files['b.typ'])
})
