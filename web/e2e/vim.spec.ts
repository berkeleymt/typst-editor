/** Vim keys. */
import { canType, expect, LOADING, test } from './support/fixtures.ts'

// The accent popup itself can't be tested: it belongs to macOS, which shows it only where text can be typed.
test('on a Mac, only insert mode is a place to type', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await alice.useMac()
  await alice.useVim()
  await alice.open('main.typ')
  const content = alice.content
  await content.click()
  await expect(content).toHaveAttribute('contenteditable', 'false')
  await expect(content).toBeFocused()

  await page.keyboard.press('g')
  await page.keyboard.press('g')
  await page.keyboard.press('0')
  await page.keyboard.press('j')
  await page.keyboard.press('i')
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.type('new ')
  await page.keyboard.press('Escape')
  await expect(content).toHaveAttribute('contenteditable', 'false')
  await expect(content).toBeFocused()
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect.poll(() => alice.savedText('main.typ')).toBe('one\nnew two\nthre')

  // The character after `f` can come from an input method, which needs a place to type.
  await page.keyboard.press('f')
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.press('q')
  await expect(content).toHaveAttribute('contenteditable', 'false')

  // The browser's own menu needs one too, to have Paste in it.
  await content.click({ button: 'right' })
  await expect(content).toHaveAttribute('contenteditable', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('$')
  await expect(content).toHaveAttribute('contenteditable', 'false')

  await page.keyboard.type('ihi')
  await expect.poll(() => alice.savedText('main.typ')).toBe('one\nnew two\nthrhie')
})

test('an iPad, which says it is a Mac, keeps a place to type for its keyboard', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one' }, 'Alice')
  const { page } = alice
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' })
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 })
  })
  await alice.useVim()
  await alice.open('main.typ')
  const content = alice.content
  await content.click()
  await page.keyboard.press('l')
  await expect(content).toHaveAttribute('contenteditable', 'true')
})

test('read only text shows a steady cursor, and a block with vim keys on', async ({ openWorkspace }) => {
  const [alice] = await openWorkspace({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await page.goto(alice.session.page('main.typ'))
  await page.locator('.cm-line').nth(1).click()
  /** A line, which has no width of its own and so never counts as visible. */
  const isSteady = async () => {
    await expect(page.locator('.cm-cursor-primary')).toHaveCSS('display', 'block')
    await expect(page.locator('.cm-cursorLayer:not(.cm-vimCursorLayer)')).toHaveCSS('animation-name', 'none')
  }
  const colorOf = (line: number) =>
    page.locator('.cm-diff-numbers .cm-gutterElement').filter({ hasText: String(line), visible: true }).evaluate((number) => getComputedStyle(number).color)
  await expect(page.locator('.cm-activeLineGutter').filter({ hasText: '2' })).toBeVisible()
  await isSteady()
  expect(await colorOf(2)).not.toBe(await colorOf(1))

  await alice.toggleVim()
  await page.locator('.cm-line').nth(1).click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  await expect(block).toBeVisible()
  await expect(block).toHaveText('t')
  await page.keyboard.press('k')
  await expect(block).toHaveText('o')
  expect(await colorOf(1)).not.toBe(await colorOf(2))

  await page.keyboard.press('x')
  expect(await alice.text()).toBe('one\ntwo\nthree')

  await alice.toggleVim()
  await page.locator('.cm-line').nth(1).click()
  await expect(block).toHaveCount(0)
  await isSteady()
  expect(await colorOf(2)).not.toBe(await colorOf(1))
})

test(':e opens files, and alone asks which', async ({ startSession }) => {
  const [alice] = await startSession(
    { 'main.typ': 'the main file', 'chapters/one.typ': 'chapter one', 'chapters/two.typ': 'chapter two', 'chapters/main.typ': 'main of chapters', 'chapters/deep/three.typ': 'chapter three', 'lib/style.typ': 'the styles' },
    'Alice',
  )
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  const content = page.locator('.cm-content')
  const run = async (command: string) => {
    await content.click()
    await page.keyboard.type(command)
    await page.keyboard.press('Enter')
  }

  await run(':e chapters/one.typ')
  await expect(content).toHaveText('chapter one')
  // From the open file's folder.
  await run(':e two.typ')
  await expect(content).toHaveText('chapter two')
  await run(':e deep/three.typ')
  await expect(content).toHaveText('chapter three')
  await run(':e ../main.typ')
  await expect(content).toHaveText('main of chapters')
  await run(':edit ../main.typ')
  await expect(content).toHaveText('the main file')
  await run(':open style.typ')
  await expect(content).toHaveText('the styles')

  await run(':e missing.typ')
  await expect(page.locator('.cm-vim-problem')).toHaveText('No file named missing.typ')
  await expect(content).toHaveText('the styles')

  await run(':e')
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('gd opens definitions, and Ctrl+O goes back', async ({ startSession }) => {
  const [alice] = await startSession(
    {
      'main.typ': '#import "lib/style.typ": title\n#let answer-line = [Answer]\n#title[Hi]\n#answer-line\n',
      'lib/style.typ': '// Styles\n#let title(body) = strong(body)\n',
    },
    'Alice',
  )
  const { page } = alice
  const cursorLine = page.locator('.cm-activeLine')
  await alice.useVim()
  await alice.open('main.typ')
  await alice.goToEndOf(4)
  await page.keyboard.type('gd')
  await expect(cursorLine).toContainText('#let answer-line', LOADING)
  await page.keyboard.press('Control+o')
  await expect(cursorLine).toHaveText('#answer-line')
  // Also from insert mode.
  await page.keyboard.press('i')
  await page.keyboard.press('F12')
  await expect(cursorLine).toContainText('#let answer-line')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+o')
  await expect(cursorLine).toHaveText('#answer-line')

  await alice.goToEndOf(3)
  await page.keyboard.type('0lgd')
  await expect(cursorLine).toContainText('#let title(body)')
  await page.keyboard.press('Control+o')
  await expect(cursorLine).toHaveText('#title[Hi]')
  await page.keyboard.press('Control+i')
  await expect(cursorLine).toContainText('#let title(body)')
})

test('a definition found late is not gone to after another key or click', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '#import "lib.typ": *\n#let here = 1\n#here\n#far\nlast\n', 'lib.typ': '#let far = 2\n' }, 'Alice')
  const { page } = alice
  const cursorLine = page.locator('.cm-activeLine')
  await page.addInitScript(() => {
    const held: (() => void)[] = []
    const asked = new Set<number>()
    let isHolding = false
    const idOf = (data: unknown, method?: string) => {
      const message = typeof data === 'string' ? JSON.parse(data) : {}
      return !method || message.method === method ? message.id : undefined
    }
    window.Worker = class extends Worker {
      postMessage(message: unknown) {
        asked.add(idOf(message, 'textDocument/definition'))
        super.postMessage(message)
      }
      addEventListener(type: string, listener: (event: Event) => void) {
        super.addEventListener(type, (event) => {
          const id = event instanceof MessageEvent ? idOf(event.data) : undefined
          if (isHolding && id !== undefined && asked.has(id)) held.push(() => listener(event))
          else listener(event)
        })
      }
    }
    Object.assign(window, {
      hold: () => void (isHolding = true),
      heldCount: () => held.length,
      release: () => {
        isHolding = false
        for (const answer of held.splice(0)) answer()
      },
    })
  })
  await alice.useVim()
  await alice.open('main.typ')
  await alice.goToEndOf(3)
  await page.keyboard.type('gd')
  await expect(cursorLine).toHaveText('#let here = 1', LOADING)

  const ask = async (line: number) => {
    await alice.goToEndOf(line)
    await page.keyboard.type('0l')
    await page.evaluate('hold()')
    await page.keyboard.type('gd')
    await expect.poll(() => page.evaluate('heldCount()')).toBe(1)
  }
  await ask(3)
  await page.keyboard.type('jj')
  await page.evaluate('release()')
  await expect(cursorLine).toHaveText('last')
  await ask(3)
  await alice.goToEndOf(5)
  await page.evaluate('release()')
  await expect(cursorLine).toHaveText('last')

  // Asked again, with the first answer coming before the last key.
  await ask(4)
  await page.keyboard.type('0lg')
  await page.evaluate('release()')
  await page.keyboard.type('d')
  await expect(cursorLine).toHaveText('#let far = 2')
  await page.keyboard.press('Control+o')
  await expect(cursorLine).toHaveText('#far')
})

test('Ctrl+O and Ctrl+I go through the places jumped from in every file', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'one\ntwo\nthree', 'two.typ': 'uno\ndos\ntres', 'three.typ': 'eins\nzwei' }, 'Alice')
  const { page } = alice
  const content = page.locator('.cm-content')
  const cursorLine = page.locator('.cm-activeLine')
  const files = page.getByRole('treegrid', { name: 'Files' })
  const edit = async (file: string) => {
    await page.keyboard.type(`:e ${file}`)
    await page.keyboard.press('Enter')
  }
  const back = async (line: string, keys = 'Control+o') => {
    await page.keyboard.press(keys)
    await expect(cursorLine).toHaveText(line)
  }
  await alice.useVim()
  await alice.open('one.typ')
  await page.locator('.cm-line').first().click()
  await page.keyboard.type('0j')
  await edit('two.typ')
  await expect(content).toContainText('uno')
  await page.keyboard.type('G')
  await expect(cursorLine).toHaveText('tres')
  await files.getByRole('row', { name: 'three.typ' }).click()
  await expect(content).toContainText('eins')
  await page.locator('.cm-line').first().click()

  await back('tres')
  await back('uno')
  await back('two')
  // Nothing before it.
  await back('two')
  await back('uno', 'Control+i')
  await back('tres', 'Control+i')
  await page.keyboard.type('2')
  await back('two')

  // Places move with the text.
  await page.keyboard.type('Onew')
  await page.keyboard.press('Escape')
  await edit('two.typ')
  // It is where it was left, so that isn't also a place to go back to.
  await expect(cursorLine).toHaveText('tres')
  await back('new')
  await back('eins')
  await back('uno')
  await back('two')
})

test('Ctrl+O finds renamed files, and passes over deleted ones', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'one', 'two.typ': 'two', 'three.typ': 'three' }, 'Alice')
  const { page } = alice
  const content = page.locator('.cm-content')
  const files = page.getByRole('treegrid', { name: 'Files' })
  await alice.useVim()
  await alice.open('one.typ')
  await alice.rename('one.typ', 'first.typ')
  await expect(page).toHaveURL(/first\.typ/)
  for (const file of ['two', 'three']) {
    await content.click()
    await page.keyboard.type(`:e ${file}.typ`)
    await page.keyboard.press('Enter')
    await expect(content).toHaveText(file)
  }
  await alice.remove('two.typ')
  await expect(files.getByRole('row', { name: 'two.typ' }).getByText('two.typ')).toHaveCSS('text-decoration-line', 'line-through')
  await content.click()
  await page.keyboard.press('Control+o')
  await expect(content).toHaveText('one')
  await expect(page).toHaveURL(/first\.typ/)
})

test('Ctrl+O goes back to another place on the same line', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'cat cat' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await alice.content.click()
  await page.keyboard.type('0*')
  await page.keyboard.press('Control+o')
  await page.keyboard.type('iA')
  await expect(alice.content).toHaveText('Acat cat')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+i')
  await page.keyboard.type('iB')
  await expect(alice.content).toHaveText('Acat Bcat')
})

test('Ctrl+O finds a file that someone else renamed', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'one.typ': 'one', 'two.typ': 'two' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.useVim()
  await alice.open('one.typ')
  await alice.content.click()
  await page.keyboard.type(':e two.typ')
  await page.keyboard.press('Enter')
  await expect(alice.content).toHaveText('two')
  await bob.rename('one.typ', 'first.typ')
  await expect(alice.fileRow('first.typ')).toBeVisible()
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('one')
  await expect(page).toHaveURL(/first\.typ/)
})

test('Ctrl+O finds a file that was first edited in the changes, and then renamed by someone else', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'one.typ': 'one', 'two.typ': 'two' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.replace('one.typ', 'one new')
  await alice.useVim()
  await alice.open('two.typ')
  await (await alice.openChanges()).getByRole('row', { name: 'one.typ', exact: true }).click()
  const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
  await expect(buffer.getByText('one new')).toBeVisible()
  await expect.poll(() => canType(page)).toBe(true)
  await buffer.getByText('one new').click()
  await page.keyboard.type('A!')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.savedText('one.typ')).toBe('one new!')
  await page.getByRole('link', { name: 'Edit file one.typ' }).click()
  await expect(alice.content).toHaveText('one new!')
  await alice.content.click()
  await page.keyboard.type(':e two.typ')
  await page.keyboard.press('Enter')
  await expect(alice.content).toHaveText('two')
  await bob.rename('one.typ', 'first.typ')
  await expect(alice.fileRow('first.typ')).toBeVisible()
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(alice.content).toHaveText('one new!')
  await expect(page).toHaveURL(/first\.typ/)
})

test('Ctrl+O goes to the end of a file with Windows line endings that is shorter now', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'one\r\ntwo\r\nend', 'two.typ': 'uno' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('one.typ')
  await alice.content.click()
  await page.keyboard.type('Gonot committed')
  await page.keyboard.press('Escape')
  await page.keyboard.type(':e two.typ')
  await page.keyboard.press('Enter')
  await expect(alice.content).toHaveText('uno')
  await alice.chooseFromMore('Stop editing')
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await alice.content.click()
  await page.keyboard.press('Control+o')
  await expect(page.locator('.cm-activeLine')).toHaveText('end')
})

test('vim messages are red only for problems', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'cat cat\ndog\ncat' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  const message = page.locator('.cm-vim-message')
  const run = async (command: string) => {
    await page.locator('.cm-content').click()
    await page.keyboard.type(command)
    await page.keyboard.press('Enter')
  }
  const color = () => message.evaluate((element) => getComputedStyle(element).color)

  await run(':%s/cat/cow/g')
  await expect(message).toHaveText('3 substitutions on 2 lines')
  expect(await alice.text()).toBe('cow cow\ndog\ncow')
  const plain = await color()
  expect(plain).toBe(await page.locator('.cm-panels').first().evaluate((panel) => getComputedStyle(panel).color))

  await run(':%s/dog/pig/')
  await expect(message).toHaveText('1 substitution on 1 line')
  expect(await color()).toBe(plain)

  await run(':%s/horse/pig/')
  await expect(message).toHaveText('No matches for /horse/im')
  expect(await color()).not.toBe(plain)

  // Refused, after another command replaced things without a message.
  await run(':g/cow/s/cow/hen/')
  await run(':%s/pig/fox/c')
  await page.keyboard.press('n')
  await expect(message).toHaveText('Nothing replaced')
  expect(await alice.text()).toBe('hen cow\npig\nhen')

  await run(':nonsense')
  await expect(message).toHaveText('Not an editor command ":nonsense"')
  expect(await color()).not.toBe(plain)
})

test('replacing in read only text says it is read only', async ({ openWorkspace }) => {
  const [alice] = await openWorkspace({ 'main.typ': 'cat cat' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await page.goto(alice.session.page('main.typ'))
  await page.locator('.cm-content').click()
  await page.keyboard.type(':%s/cat/cow/')
  await page.keyboard.press('Enter')
  await expect(page.locator('.cm-vim-problem')).toHaveText('This file is read only')
  expect(await alice.text()).toBe('cat cat')
})

test('the letter under the cursor stays put while a command waits for more keys', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await page.locator('.cm-line').nth(1).click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  await expect(block).toHaveText('t')
  const heightOf = () => block.evaluate((cursor) => cursor.getBoundingClientRect().height)
  const letterTop = () =>
    block.evaluate((cursor) => {
      const letter = document.createRange()
      letter.selectNodeContents(cursor)
      return letter.getBoundingClientRect().top
    })
  const textTop = await page.locator('.cm-line').nth(1).evaluate((line) => {
    const text = document.createRange()
    text.selectNodeContents(line)
    return text.getBoundingClientRect().top
  })
  const height = await heightOf()
  expect(Math.abs((await letterTop()) - textTop)).toBeLessThan(0.5)

  for (const key of ['c', 'r']) {
    await page.keyboard.press(key)
    await expect.poll(heightOf).toBeLessThan(height)
    expect(Math.abs((await letterTop()) - textTop)).toBeLessThan(0.5)
    await page.keyboard.press('Escape')
    await expect.poll(heightOf).toBe(height)
  }
})

test('the block cursor is as wide on a space as on a letter', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'a b' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('0')
  const block = page.locator('.cm-fat-cursor')
  const widthOf = () => block.evaluate((cursor) => cursor.getBoundingClientRect().width)
  await expect(block).toHaveText('a')
  const width = await widthOf()
  expect(width).toBeGreaterThan(0)

  await page.keyboard.press('l')
  await expect.poll(() => block.evaluate((cursor) => cursor.textContent)).toBe(' ')
  expect(await widthOf()).toBeCloseTo(width, 1)
  await page.keyboard.press('c')
  await expect.poll(() => block.evaluate((cursor) => getComputedStyle(cursor).clipPath)).not.toBe('none')
  expect(await widthOf()).toBeCloseTo(width, 1)
})

test('c on selected lines leaves one to type in', async ({ startSession }) => {
  const text = 'one\ntwo\nthree\nfour\n'
  const [alice] = await startSession({ 'a.typ': text }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  const cases = [
    { from: 'two', keys: 'Vjcnew', after: 'one\nnew\nfour\n' },
    { from: 'three', keys: 'Vkcnew', after: 'one\nnew\nfour\n' },
    { from: 'two', keys: 'VSnew', after: 'one\nnew\nthree\nfour\n' },
    { from: 'two', keys: 'vCnew', after: 'one\nnew\nthree\nfour\n' },
    { from: 'two', keys: '0vlcn', after: 'one\nno\nthree\nfour\n' },
  ]
  for (const { from, keys, after } of cases) {
    await page.locator('.cm-line').getByText(from, { exact: true }).click()
    await page.keyboard.type(keys)
    await expect.poll(() => alice.savedText('a.typ')).toBe(after)
    await page.keyboard.press('Escape')
    await page.keyboard.type('u')
    await expect.poll(() => alice.savedText('a.typ')).toBe(text)
  }

  // The dot repeats it, and what was there can be put elsewhere.
  await page.locator('.cm-line').getByText('one', { exact: true }).click()
  await page.keyboard.type('Vcnew')
  await page.keyboard.press('Escape')
  await page.keyboard.type('jj.')
  await expect.poll(() => alice.savedText('a.typ')).toBe('new\ntwo\nnew\nfour\n')
  await page.keyboard.type('jp')
  await expect.poll(() => alice.savedText('a.typ')).toBe('new\ntwo\nnew\nfour\nthree\n')
})

test('changing lines keeps an empty one to put elsewhere, and S takes the whole lines of a block', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'two\n\nfour\n', 'b.typ': 'abcde\nfghij\nk\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('a.typ')
  await page.locator('.cm-line').getByText('two', { exact: true }).click()
  await page.keyboard.type('Vjcnew')
  await page.keyboard.press('Escape')
  await page.keyboard.type('jp')
  await expect.poll(() => alice.savedText('a.typ')).toBe('new\nfour\ntwo\n\n')

  await alice.open('b.typ')
  for (const [key, after] of [
    ['S', 'new\nk\n'],
    ['C', 'anew\nfnew\nk\n'],
  ]) {
    await page.locator('.cm-line').getByText('abcde', { exact: true }).click()
    await page.keyboard.type('0l')
    await page.keyboard.press('Control+v')
    await page.keyboard.type(`jl${key}new`)
    await expect.poll(() => alice.savedText('b.typ')).toBe(after)
    await page.keyboard.press('Escape')
    await page.keyboard.type('u')
    await expect.poll(() => alice.savedText('b.typ')).toBe('abcde\nfghij\nk\n')
  }
})

test(']c and [c go through the changes of a file, with a count and with an operator', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\nSix\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  const isOnLine = (line: number) => expect(page.getByText(`Ln ${line}, Col 1`, { exact: true })).toBeVisible()
  await alice.content.locator('.cm-line').first().click()
  await page.keyboard.type('gg]c')
  await isOnLine(1)
  await page.keyboard.type('2GA!')
  await page.keyboard.press('Escape')
  await page.keyboard.type('5GA!')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.markedLines()).toEqual(['2 changed', '5 changed'])

  await page.keyboard.type('gg]c')
  await isOnLine(2)
  await page.keyboard.type(']c')
  await isOnLine(5)
  await page.keyboard.type(']c')
  await isOnLine(2)
  await page.keyboard.type('[c')
  await isOnLine(5)
  await page.keyboard.type('gg2]c')
  await isOnLine(5)
  await page.keyboard.press('Control+o')
  await isOnLine(1)
  await page.keyboard.type('3Gd]c')
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\nTwo!\nFive!\nSix\n')
})

test('an operator with ]c or ]d does nothing where there is no change or error to go to', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '😀 Hello\nTwo\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await alice.content.locator('.cm-line').first().click()
  await page.keyboard.type('ggd]cd]dv]c')
  await expect(page.getByText('VISUAL')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.type('c]c')
  await expect(page.getByText('NORMAL')).toBeVisible()
  await expect(alice.content.locator('.cm-line').first()).toHaveText('😀 Hello')
  // On the only change there is.
  await page.keyboard.type('jA!')
  await page.keyboard.press('Escape')
  await page.keyboard.type('0d]cgg.A!')
  await expect.poll(() => alice.savedText('main.typ')).toBe('😀 Hello!\nTwo!\n')
})

test(']d and [d go through the errors of a file and say what is wrong', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Doors\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await expect(alice.preview).toContainText('Doors', LOADING)
  await alice.content.click()
  await page.keyboard.press('i')
  await alice.replaceText('Doors\n#let = 1\nRow\n#let = 2\n')
  await expect(page.locator('.cm-lintRange-error')).toHaveCount(2, LOADING)
  await page.keyboard.press('Escape')
  const isOnLine = (line: number) => expect(page.getByText(new RegExp(`^Ln ${line}, Col \\d+$`))).toBeVisible()
  await alice.content.locator('.cm-line').first().click()
  await page.keyboard.type('gg]d')
  await isOnLine(2)
  await expect(page.locator('.cm-tooltip-lint')).toBeVisible()
  await expect(page.getByText('NORMAL')).toBeVisible()
  await page.keyboard.type(']d')
  await isOnLine(4)
  await page.keyboard.type(']d')
  await isOnLine(2)
  await page.keyboard.type('[d')
  await isOnLine(4)
  await page.keyboard.type('gg2]d')
  await isOnLine(4)
  await page.keyboard.type('gg]d')
  await isOnLine(2)
  // Right after it.
  await page.keyboard.type('l[d')
  await isOnLine(2)
  await page.keyboard.type(']dv[d')
  await isOnLine(2)
  await expect(page.getByText('VISUAL')).toBeVisible()
})

test('[d goes to where errors that overlap start', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Doors\n' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await expect(alice.preview).toContainText('Doors', LOADING)
  await alice.content.click()
  await page.keyboard.press('i')
  // Both `2` and `2x` are marked.
  await alice.replaceText('#(-2x) Doors\n')
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-lintRange-error').first()).toBeVisible(LOADING)
  await alice.content.locator('.cm-line').first().click()
  await page.keyboard.type('0f)[d')
  await expect(page.getByText('Ln 1, Col 4', { exact: true })).toBeVisible()
})

test('search highlights stay away once they are cleared', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\none\ntwo' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await alice.content.click()
  const matches = page.locator('.cm-searchMatch')
  // Longer than the extension once took to show them.
  const expectNone = async () => {
    await page.waitForTimeout(200)
    await expect(matches).toHaveCount(0, { timeout: 1 })
  }

  await page.keyboard.type('/one')
  await expect(matches).toHaveCount(2)
  await page.keyboard.press('Enter')
  await expect(matches).toHaveCount(2)
  await page.keyboard.type(':noh')
  await page.keyboard.press('Enter')
  await expectNone()

  // Cancelling another search doesn't bring the last one back.
  await page.keyboard.type('/two')
  await expect(matches).toHaveText(['two', 'two'])
  await page.keyboard.press('Escape')
  await expectNone()

  // Right after a search too.
  await page.keyboard.type('n')
  await page.keyboard.press('Escape')
  await expectNone()

  await page.keyboard.type('n')
  await expect(matches).toHaveText(['one', 'one'])
})

test('cancelling a search brings back what was highlighted before it', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\none\ntwo' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await alice.content.click()
  const matches = page.locator('.cm-searchMatch')

  // Left without running it, so there is no search to go back to.
  await page.keyboard.type(':s/one')
  await expect(matches).toHaveText(['one', 'one'])
  await alice.content.click()
  await page.keyboard.type('/two')
  await expect(matches).toHaveText(['two', 'two'])
  await page.keyboard.press('Escape')
  await expect(matches).toHaveText(['one', 'one'])

  await page.keyboard.type('/two')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/one')
  await expect(matches).toHaveText(['one', 'one'])
  await page.keyboard.press('Escape')
  await expect(matches).toHaveText(['two', 'two'])
})

test('cancelling a search leaves n going to every match of the one before', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\nONE\ntwo\none' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  await alice.content.click()
  const matches = page.locator('.cm-searchMatch')

  await page.keyboard.type('gg/one')
  await page.keyboard.press('Enter')
  await page.keyboard.type('gg/two')
  await expect(matches).toHaveText(['two'])
  await page.keyboard.press('Escape')
  await expect(matches).toHaveText(['one', 'ONE', 'one'])
  await page.keyboard.type('ggn')
  await expect(page.locator('.cm-activeLine')).toHaveText('ONE')
})
