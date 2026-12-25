/** Vim keys where several files are one text. */
import { canType, expect, LOADING, type Person, saying, test } from './support/fixtures.ts'

async function openChanges({ page, session }: Person, files: Record<string, string>) {
  for (const [path, data] of Object.entries(files)) expect((await page.context().request.put(`${session.api}/files/${path}`, { data })).ok()).toBe(true)
  const [first] = Object.keys(files)
  await page.goto(`${new URL(page.url()).pathname}?file=${first}&changes=${first}`)
  // The others can be too far down to be there.
  await expect(page.getByRole('link', { name: `Edit file ${first}` })).toBeVisible()
  await expect(page.getByText('Loading…')).toHaveCount(0)
  await expect.poll(() => canType(page)).toBe(true)
}
const line = ({ page }: Person, text: string) => page.locator('.cm-line:not(.cm-diff-removed)').filter({ hasText: saying(text) })
const active = ({ page }: Person) => page.locator('.cm-activeLine')
const numbers = ({ page }: Person) => page.locator('.cm-diff-numbers .cm-gutterElement:visible').allTextContents().then((all) => all.filter((text) => text && text !== '999'))
const colon = async ({ page }: Person, command: string) => {
  await page.keyboard.type(`:${command}`)
  await page.keyboard.press('Enter')
  await expect(page.locator('.cm-vim-panel input')).toHaveCount(0)
}
const FILES = { 'a.typ': 'a1\na2\na3\na4\n', 'b.typ': 'b1\nb2\nb3\nb4\nb5\n' }

test("line numbers in vim commands are those of the cursor's file", async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, FILES)
  await line(alice, 'b1').click()
  await page.keyboard.type('4G')
  await expect(active(alice)).toHaveText('b4')
  await colon(alice, '2')
  await expect(active(alice)).toHaveText('b2')
  await colon(alice, '3,4d')
  await expect.poll(() => alice.savedText('b.typ')).toBe('b1\nb2\nb5\n')
  // The command is there again as it was typed.
  await page.keyboard.type(':')
  await page.keyboard.press('ArrowUp')
  await expect(page.locator('.cm-vim-panel input')).toHaveValue('3,4d')
  await page.keyboard.press('Escape')
  await colon(alice, '$')
  await expect(active(alice)).toHaveText('')
  await page.keyboard.type('gg')
  await expect(active(alice)).toHaveText('a1')
  await page.keyboard.type('Gk')
  await expect(active(alice)).toHaveText('b5')
  expect(await alice.savedText('a.typ')).toBe(FILES['a.typ'])
})

test('commands with line numbers are repeated in the same file, and :g runs on the lines it found', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, FILES)
  await line(alice, 'b1').click()
  await colon(alice, '2d')
  await expect.poll(() => alice.savedText('b.typ')).toBe('b1\nb3\nb4\nb5\n')
  await page.keyboard.type('@:')
  await expect.poll(() => alice.savedText('b.typ')).toBe('b1\nb4\nb5\n')
  await colon(alice, '1+1d')
  await expect.poll(() => alice.savedText('b.typ')).toBe('b1\nb5\n')
  expect(await alice.savedText('a.typ')).toBe(FILES['a.typ'])
  await colon(alice, 'g/a[23]/d')
  await expect.poll(() => alice.savedText('a.typ')).toBe('a1\na4\n')
  expect(await alice.savedText('b.typ')).toBe('b1\nb5\n')
})

test('a command for lines that search results leave out changes nothing', async ({ startSession }) => {
  const rows = Array.from({ length: 40 }, (_, i) => (i === 9 || i === 29 ? `Walrus ${i + 1}` : `Row ${i + 1}`))
  const text = `${rows.join('\n')}\n`
  const [alice] = await startSession({ 'a.typ': 'Walrus\n', 'b.typ': text }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await page.keyboard.press('ControlOrMeta+Shift+f')
  await page.keyboard.type('Walrus')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(page.locator('.cm-diff-header')).toHaveCount(2)
  await expect.poll(() => canType(page)).toBe(true)
  await line(alice, 'Walrus 10').click()
  for (const [command, missing] of [['1d', 1], ['20d', 20], ['10,30d', 13], ['.,30d', 13], ['99d', 99]] as const) {
    await colon(alice, command)
    await expect(page.locator('.cm-vim-message').last()).toHaveText(new RegExp(`Line ${missing} is not shown here`))
  }
  await colon(alice, '20')
  await expect(active(alice)).toHaveText('Row 12')
  // Only this is changed.
  await colon(alice, '10d')
  await expect.poll(() => alice.savedText('b.typ')).toBe(text.replace('Walrus 10\n', ''))
})

test('line numbers can count from the cursor through all the files', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, FILES)
  await page.getByRole('button', { name: 'Editor settings' }).click()
  await page.getByText('Relative line numbers').click()
  await page.keyboard.press('Escape')
  await line(alice, 'a3').click()
  await expect.poll(() => numbers(alice)).toEqual(['2', '1', '3', '1', '2', '3', '4', '5', '6', '7', '8'])
  await page.keyboard.type('4j')
  await expect(active(alice)).toHaveText('b2')
  await expect.poll(() => numbers(alice)).toEqual(['6', '5', '4', '3', '2', '1', '2', '1', '2', '3', '4'])
})

test('zt, H and folding keep to what is below the header and in the file', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const rows = (name: string) => Array.from({ length: 60 }, (_, i) => `${name}${i + 1}\n`).join('')
  await openChanges(alice, { 'a.typ': `= Title\n${rows('a')}`, 'b.typ': rows('b') })
  await line(alice, 'a1').click()
  await page.keyboard.type('30Gzt')
  await expect.poll(async () => {
    const [text, area] = [await line(alice, 'a29').boundingBox(), await page.locator('.cm-scroller').last().boundingBox()]
    // As far down as the row that stays at the top is high.
    const row = await page.locator('.cm-diff-row').first().boundingBox()
    return Math.abs((text?.y ?? 0) - (area?.y ?? 0) - (row?.height ?? 0))
  }).toBeLessThan(4)
  await page.keyboard.type('5jH')
  await expect(active(alice)).toHaveText('a29')

  await page.keyboard.type('zc')
  await expect(page.locator('.cm-foldPlaceholder')).toHaveText('60 lines')
  await expect(line(alice, 'b1')).toBeVisible()
  await page.keyboard.type('zo')
  await expect(line(alice, 'a1')).toBeVisible()
})

test('undo puts back several cursors, and "." leaves out what a colleague typed', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'a.typ': '', 'b.typ': '' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'one\n', 'b.typ': 'two\nlast\n' })
  const saved = async () => `${await alice.savedText('a.typ')}${await alice.savedText('b.typ')}`
  await line(alice, 'one').click()
  for (const key of ['0', 'Control+Alt+ArrowDown', 'Control+Alt+ArrowDown', 'x']) await page.keyboard.press(key)
  await expect.poll(saved).toBe('ne\nwo\nlast\n')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('u')
  await expect.poll(saved).toBe('one\ntwo\nlast\n')
  await page.keyboard.press('x')
  await expect.poll(saved).toBe('ne\nwo\nlast\n')

  await page.keyboard.press('Escape')
  await bob.open('a.typ')
  await line(alice, 'last').click()
  await page.keyboard.type('0iHi ')
  await bob.typeAtEndOf(1, ' Bob')
  await expect(line(alice, 'ne Bob')).toBeVisible()
  await page.keyboard.type('there ')
  await page.keyboard.press('Escape')
  await page.keyboard.type('.')
  await expect.poll(saved).toBe('ne Bob\nwo\nHi thereHi there  last\n')
  expect(await page.locator('.cm-line').allTextContents()).toContain('ne Bob')
})

test('Ctrl+O goes back to the changes and to search results from a definition', async ({ startSession }) => {
  const lib = { 'lib.typ': '#let far = 2\n' }
  const [alice] = await startSession({ 'a.typ': '', 'b.typ': '', ...lib }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await openChanges(alice, { 'a.typ': 'a1\n', 'b.typ': '#import "lib.typ": *\n#far\nb3\n' })
  const goThere = async () => {
    const there = page.locator('.cm-activeLine').getByText('#let far = 2')
    await expect(async () => {
      // While tinymist loads, an earlier try can still get there.
      if (await there.isHidden()) {
        await line(alice, '#far').click({ timeout: 3_000 })
        await page.keyboard.type('0lgd')
      }
      await expect(active(alice)).toHaveText('#let far = 2', { timeout: 3_000 })
    }).toPass(LOADING)
  }
  await goThere()
  await page.keyboard.press('Control+o')
  await expect(page.getByRole('textbox', { name: 'Uncommitted changes' })).toBeVisible()
  await expect(active(alice)).toHaveText('#far')
  await page.keyboard.press('Control+i')
  await expect(active(alice)).toHaveText('#let far = 2')

  await page.keyboard.press('ControlOrMeta+Shift+f')
  await page.keyboard.type('#far')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(page.locator('.cm-diff-header')).toHaveCount(1)
  await goThere()
  await page.keyboard.press('Control+o')
  await expect(page.getByRole('textbox', { name: 'Search results' })).toBeVisible()
  await expect(active(alice)).toHaveText('#far')
  await expect(page.getByText('NORMAL', { exact: false }).last()).toBeVisible()
})

test('in the changes, ]d and [d go through the errors of every file and open the folds they are in', async ({ startSession }) => {
  const [alice, bob] = await startSession(
    { 'main.typ': `Top\n${'Row\n'.repeat(30)}#include "other.typ"\nSee @lost\n`, 'other.typ': 'Other\n' },
    'Alice',
    'Bob',
  )
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await bob.open('main.typ')
  await bob.typeAtEndOf(1, '!')
  await bob.open('other.typ')
  await bob.replaceText('Other\nSee @gone\n')
  await expect.poll(() => bob.savedText('main.typ')).toContain('Top!')
  await expect.poll(() => bob.savedText('other.typ')).toContain('gone')
  await page.goto(`${new URL(page.url()).pathname}?file=main.typ&changes=main.typ`)
  const folds = page.locator('.cm-foldPlaceholder')
  await expect(folds).toHaveCount(1)
  await expect(page.locator('.cm-lintRange-error')).toHaveText('@gone', LOADING)
  await expect(page.getByText('2 errors', { exact: true })).toBeVisible()
  await line(alice, 'Top!').click()
  await page.keyboard.type(']d')
  await expect(active(alice)).toHaveText('See @lost')
  await expect(folds).toHaveCount(0)
  await expect(page.getByText('NORMAL')).toBeVisible()
  await page.keyboard.type(']d')
  await expect(active(alice)).toHaveText('See @gone')
  await page.keyboard.type(']d')
  await expect(active(alice)).toHaveText('See @lost')
  await page.keyboard.type('[d')
  await expect(active(alice)).toHaveText('See @gone')
  await page.keyboard.type('[d')
  await expect(active(alice)).toHaveText('See @lost')
})

for (const view of ['the changes', 'a file']) {
  test(`in ${view}, commands on lines around a removed one never put it in the file`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'a1\na2\na3\na4\n', 'b.typ': '' }, 'Alice')
    const { page } = alice
    const start = 'a1\na3\na4\n'
    await alice.useVim()
    await alice.open('a.typ')
    if (view === 'the changes') await openChanges(alice, { 'a.typ': start })
    else {
      expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: start })).ok()).toBe(true)
      await alice.clickMark(1)
    }
    const removed = page.locator('.cm-line.cm-diff-removed')
    await expect(removed).toHaveText(['a2'])
    const saved = (text: string) => expect.poll(() => alice.savedText('a.typ')).toBe(text)

    for (const [keys, after] of [
      ['gUj', 'A1\na3\na4\n'],
      ['g~j', 'A1\na3\na4\n'],
      ['cjq', 'q\na3\na4\n'],
      ['dj', 'a3\na4\n'],
      // It counts what is there to see.
      ['3dd', 'a4\n'],
      ['ddp', 'a3\na1\na4\n'],
      ['yjP', 'a1\na1\na3\na4\n'],
      ['Vj>', '  a1\na3\na4\n'],
      ['$vjd', 'a\na3\na4\n'],
    ]) {
      await test.step(keys, async () => {
        await line(alice, 'a1').click()
        await page.keyboard.type(`0${keys}`)
        if (keys.startsWith('c')) await page.keyboard.press('Escape')
        await saved(after)
        for (let i = 0; i < 3 && (await alice.savedText('a.typ')) !== start; i++) {
          await page.keyboard.press('u')
          await page.waitForTimeout(300)
        }
        await saved(start)
        await expect(removed).toHaveText(['a2'])
      })
    }

    // Nor does repeating what was refused.
    await removed.click()
    await page.keyboard.type('Ax')
    await page.keyboard.press('Escape')
    await page.keyboard.type('.')
    await expect(removed).toHaveText(['a2'])
    await saved(start)

    // The cursor can go in, and take its text along.
    await page.keyboard.type('yy')
    await line(alice, 'a4').click()
    await page.keyboard.type('p')
    await saved('a1\na3\na4\na2\n')
    await page.keyboard.type('u')
    await saved(start)

    await colon(alice, '%s/a/b/')
    await expect(page.locator('.cm-vim-message').last()).toHaveText('3 substitutions on 3 lines')
    await saved('b1\nb3\nb4\n')
  })
}

test('in a file, joining lines and going to a bracket pass over removed lines', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '#f(\n  old)\n  new)\nend\n' }, 'Alice')
  const { page } = alice
  const start = '#f(\n  new)\nend\n'
  await alice.useVim()
  await alice.open('a.typ')
  expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: start })).ok()).toBe(true)
  await alice.clickMark(1)
  const removed = page.locator('.cm-line.cm-diff-removed')
  await expect(removed).toHaveText(['  old)'])
  for (const [keys, after] of [
    ['J', '#f( new)\nend\n'],
    ['3J', '#f( new) end\n'],
    ['VjjJ', '#f( new)\nend\n'],
    ['gJ', '#f(  new)\nend\n'],
    ['$d%', '#f\nend\n'],
    ['jj0di(', '#f()\nend\n'],
  ]) {
    await test.step(keys, async () => {
      await line(alice, '#f(').click()
      await page.keyboard.type(`0${keys}`)
      await expect.poll(() => alice.savedText('a.typ')).toBe(after)
      for (let i = 0; i < 3 && (await alice.savedText('a.typ')) !== start; i++) {
        await page.keyboard.press('u')
        await page.waitForTimeout(300)
      }
      await expect.poll(() => alice.savedText('a.typ')).toBe(start)
      await expect(removed).toHaveText(['  old)'])
    })
  }
})

test('in the changes, text in brackets ends in its own file', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '#f(\n  old)\n', 'b.typ': 'b1\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const files = { 'a.typ': '#f(\n  new\n', 'b.typ': 'b2)\n' }
  await openChanges(alice, files)
  await line(alice, '  new').click()
  await page.keyboard.type('di(')
  // Something that is saved after it.
  await line(alice, 'b2)').click()
  await page.keyboard.type('0x')
  await expect.poll(() => alice.savedText('b.typ')).toBe('2)\n')
  expect(await alice.savedText('a.typ')).toBe(files['a.typ'])
})

test('joining lines leaves the cursor on a character, and visual mode', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': '\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  for (const [text, keys, after] of [
    ['ab\n\ncd\n', 'Jx', 'a\ncd\n'],
    ['a😀\n\ncd\n', 'Jx', 'a\ncd\n'],
    ['ab\ncd\nef\n', 'VJx', 'b\ncd\nef\n'],
    ['ab\ncd\nef\n', 'VjJx', 'abcd\nef\n'],
  ]) {
    await test.step(keys, async () => {
      expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: text })).ok()).toBe(true)
      await expect.poll(() => alice.text()).toBe(text)
      await alice.content.locator('.cm-line').first().click()
      await page.keyboard.type(`gg0${keys}`)
      await expect.poll(() => alice.savedText('a.typ')).toBe(after)
      await expect(page.getByText('NORMAL')).toBeVisible()
    })
  }
})

for (const view of ['the changes', 'a file']) {
  test(`in ${view}, ddp on a removed line pastes it into the file`, async ({ startSession }) => {
    const [alice] = await startSession({ 'a.typ': 'a1\na2\na3\na4\n', 'b.typ': '' }, 'Alice')
    const { page } = alice
    const start = 'a1\na3\na4\n'
    await alice.useVim()
    await alice.open('a.typ')
    if (view === 'the changes') await openChanges(alice, { 'a.typ': start })
    else {
      expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: start })).ok()).toBe(true)
      await alice.clickMark(1)
    }
    const removed = page.locator('.cm-line.cm-diff-removed')
    await removed.filter({ hasText: 'a2' }).click()
    await expect(active(alice)).toHaveText('a2')

    // Deleting it changes nothing, as it isn't in the file.
    await page.keyboard.type('dd')
    await expect(removed).toHaveText(['a2'])
    expect(await alice.savedText('a.typ')).toBe(start)
    await page.keyboard.type('p')
    await expect.poll(() => alice.savedText('a.typ')).toBe('a1\na2\na3\na4\n')
    await page.keyboard.type('u')
    await expect.poll(() => alice.savedText('a.typ')).toBe(start)
  })
}

test('Enter at the end of a file adds one line break in both views', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'one', 'b.typ': '' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '\n')
  await expect.poll(() => alice.savedText('a.typ')).toBe('one\n')
  await openChanges(alice, { 'a.typ': 'two' })
  await line(alice, 'two').click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect.poll(() => alice.savedText('a.typ')).toBe('two\n')
})

test('cc works at every cursor in a file', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'one\ntwo\nthree\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await line(alice, 'one').click()
  await line(alice, 'three').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.type('ccnew')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.savedText('a.typ')).toBe('new\ntwo\nnew\n')
  await page.keyboard.type('u')
  await expect.poll(() => alice.savedText('a.typ')).toBe('one\ntwo\nthree\n')
})
