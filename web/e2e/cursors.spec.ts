/** Several cursors at once, with and without vim keys. */
import { expect, expectText, type Person, test } from './support/fixtures.ts'

const TEXT = '#let foo = 1\n$ foo $ and $ foo $\n#let food = foo\nlast'

/** Where a character of the open file is on the screen; its left edge. */
const placeOf = (person: Person, line: number, column: number) =>
  person.content.evaluate(
    (content, [line, column]) => {
      const walker = document.createTreeWalker(content.querySelectorAll('.cm-line')[line - 1], NodeFilter.SHOW_TEXT, (node) =>
        // Without the names at other people's cursors.
        node.parentElement!.closest('.cm-ySelectionCaret') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
      )
      let left = column - 1
      while (walker.nextNode()) {
        const { length } = walker.currentNode as Text
        if (left < length) {
          const range = document.createRange()
          range.setStart(walker.currentNode, left)
          range.setEnd(walker.currentNode, left + 1)
          const { x, y, height } = range.getBoundingClientRect()
          return { x: x + 1, y: y + height / 2 }
        }
        left -= length
      }
      throw new Error(`No column ${column} in line ${line}`)
    },
    [line, column],
  )

async function clickAt(person: Person, line: number, column: number) {
  const { x, y } = await placeOf(person, line, column)
  await person.page.mouse.click(x, y)
}

async function press(person: Person, ...keys: string[]) {
  for (const key of keys) await person.page.keyboard.press(key)
}

const useMac = (person: Person) => person.page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))

for (const keys of ['normal', 'vim']) {
  const isVim = keys === 'vim'
  /** With vim keys, replaces what is selected and goes back to normal mode. */
  const replace = async (person: Person, text: string) => {
    if (isVim) await press(person, 'c')
    await person.page.keyboard.insertText(text)
    if (isVim) await press(person, 'Escape')
  }

  test(`Cmd+D selects the word at the cursor, then its next matches (${keys} keys)`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': TEXT }, 'Alice')
    await useMac(alice)
    if (isVim) await alice.useVim()
    await alice.open('main.typ')
    await clickAt(alice, 1, 7)
    await press(alice, 'Meta+d', 'Meta+d', 'Meta+d')
    await replace(alice, 'bar')
    await expectText([alice], 'main.typ', '#let bar = 1\n$ bar $ and $ bar $\n#let food = foo\nlast')

    // One step back for every cursor, and they are all still there.
    await press(alice, isVim ? 'u' : 'Meta+z')
    await expectText([alice], 'main.typ', TEXT)
    if (isVim) await press(alice, 'i')
    await alice.type('x')
    if (!isVim) await expectText([alice], 'main.typ', '#let x = 1\n$ x $ and $ x $\n#let food = foo\nlast')
    else await expectText([alice], 'main.typ', '#let xfoo = 1\n$ xfoo $ and $ xfoo $\n#let food = foo\nlast')
  })

  test(`Cmd+D takes the punctuation where there is no word (${keys} keys)`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': TEXT }, 'Alice')
    await useMac(alice)
    if (isVim) await alice.useVim()
    await alice.open('main.typ')
    // As when a file has just been opened, with the cursor before the first `#`.
    await alice.content.focus()
    await press(alice, 'Meta+d', 'Meta+d')
    await replace(alice, '%')
    await expectText([alice], 'main.typ', '%let foo = 1\n$ foo $ and $ foo $\n%let food = foo\nlast')
  })

  test(`Cmd+Shift+L selects every match (${keys} keys)`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': TEXT }, 'Alice')
    await useMac(alice)
    if (isVim) await alice.useVim()
    await alice.open('main.typ')
    await clickAt(alice, 2, 4)
    await press(alice, 'Meta+Shift+l')
    await replace(alice, 'bar')
    await expectText([alice], 'main.typ', '#let bar = 1\n$ bar $ and $ bar $\n#let food = bar\nlast')
  })

  test(`cursors are added above, below and with a click (${keys} keys)`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree\nfour' }, 'Alice')
    await useMac(alice)
    if (isVim) await alice.useVim()
    await alice.open('main.typ')
    await clickAt(alice, 2, 1)
    await press(alice, 'Meta+Alt+ArrowUp', 'Meta+Alt+ArrowDown')
    const { x, y } = await placeOf(alice, 4, 3)
    await alice.page.keyboard.down('Meta')
    await alice.page.mouse.click(x, y)
    await alice.page.keyboard.up('Meta')
    if (isVim) await press(alice, 'i')
    await alice.type('- ')
    await expectText([alice], 'main.typ', '- one\n- two\n- three\nfo- ur')

    await press(alice, 'Escape')
    if (isVim) await press(alice, 'Escape')
    // Only one is left.
    await clickAt(alice, 1, 1)
    if (isVim) await press(alice, 'i')
    await alice.type('x')
    await expectText([alice], 'main.typ', 'x- one\n- two\n- three\nfo- ur')
  })

  test(`Option and dragging selects a column (${keys} keys)`, async ({ startSession }) => {
    const [alice] = await startSession({ 'main.typ': 'abcdef\nabcdef\nabcdef' }, 'Alice')
    await useMac(alice)
    if (isVim) await alice.useVim()
    await alice.open('main.typ')
    const [from, to] = [await placeOf(alice, 1, 2), await placeOf(alice, 3, 4)]
    await alice.page.keyboard.down('Alt')
    await alice.page.mouse.move(from.x, from.y)
    await alice.page.mouse.down()
    await alice.page.mouse.move(to.x, to.y, { steps: 5 })
    await alice.page.mouse.up()
    await alice.page.keyboard.up('Alt')
    await replace(alice, '-')
    await expectText([alice], 'main.typ', 'a-def\na-def\na-def')
  })

  test(`several cursors keep their places while a colleague types (${keys} keys)`, async ({ startSession }) => {
    const people = await startSession({ 'main.typ': TEXT }, 'Alice', 'Bob')
    const [alice, bob] = people
    await useMac(alice)
    if (isVim) await alice.useVim()
    await Promise.all(people.map((person) => person.open('main.typ')))
    await clickAt(alice, 1, 7)
    await press(alice, 'Meta+d')
    await bob.typeAtEndOf(4, '!')
    await expect.poll(() => alice.text()).toBe(`${TEXT}!`)
    await clickAt(bob, 1, 1)
    await bob.type('A')
    await expect.poll(() => alice.text()).toBe(`A${TEXT}!`)
    await press(alice, 'Meta+d')
    await bob.type('B')
    await expect.poll(() => alice.text()).toBe(`AB${TEXT}!`)
    if (isVim) await press(alice, 'c')
    await alice.type('b')
    await expect.poll(() => bob.text()).toBe('AB#let b = 1\n$ b $ and $ foo $\n#let food = foo\nlast!')
    await bob.type('C')
    await expect.poll(() => alice.text()).toContain('ABC')
    await alice.type('ar')
    await expectText(people, 'main.typ', 'ABC#let bar = 1\n$ bar $ and $ foo $\n#let food = foo\nlast!')
  })
}

test('vim commands work at every cursor, and undo as one step', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one two\nsix ten\nend' }, 'Alice')
  await alice.useVim()
  await alice.open('main.typ')
  await clickAt(alice, 1, 1)
  await press(alice, 'Control+Alt+ArrowDown', 'x', 'x')
  await expectText([alice], 'main.typ', 'e two\nx ten\nend')
  await press(alice, 'u')
  await expectText([alice], 'main.typ', 'ne two\nix ten\nend')
  await press(alice, 'u')
  await expectText([alice], 'main.typ', 'one two\nsix ten\nend')

  await press(alice, 'c', 'w')
  await alice.page.keyboard.insertText('new')
  await press(alice, 'Escape', 'w', '.')
  await expectText([alice], 'main.typ', 'new new\nnew new\nend')
  await press(alice, 'u')
  await expectText([alice], 'main.typ', 'new two\nnew ten\nend')
  await press(alice, 'u')
  await expectText([alice], 'main.typ', 'one two\nsix ten\nend')

  // Both cursors end up on the one line that is left.
  await press(alice, 'd', 'd', 'i')
  await alice.type('x')
  await expectText([alice], 'main.typ', 'xend')
})

test("vim's I and A type on either side of every match", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'a foo, foo' }, 'Alice')
  await useMac(alice)
  await alice.useVim()
  await alice.open('main.typ')
  await clickAt(alice, 1, 3)
  await press(alice, 'Meta+d', 'Meta+d', 'I')
  await alice.type('_')
  await press(alice, 'Escape', 'Escape')
  await expectText([alice], 'main.typ', 'a _foo, _foo')
  await press(alice, '0', 'w', 'Meta+Shift+l', 'A')
  await alice.type('_')
  await expectText([alice], 'main.typ', 'a _foo_, _foo_')
})

test("vim's . repeats a visual I at the cursor", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'a foo\nbar' }, 'Alice')
  await alice.useVim()
  await alice.open('main.typ')
  await clickAt(alice, 1, 3)
  await press(alice, 'v', 'e', 'I')
  await alice.type('_')
  await press(alice, 'Escape', 'j', '0', '.')
  await expectText([alice], 'main.typ', 'a _foo\n_bar')
})

test("vim's undo and redo put every cursor on a character", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'ab\ncd\nend', 'emoji.typ': 'abcd\n🙂' }, 'Alice')
  await alice.useVim()
  await alice.open('main.typ')
  await clickAt(alice, 1, 2)
  await press(alice, 'Control+Alt+ArrowDown', 'x', 'u', 'Control+r')
  await expectText([alice], 'main.typ', 'a\nc\nend')
  await press(alice, 'i')
  await alice.type('X')
  await expectText([alice], 'main.typ', 'Xa\nXc\nend')
  await press(alice, 'Escape')

  await alice.switchTo('emoji.typ')
  await clickAt(alice, 1, 4)
  await press(alice, 'Control+Alt+ArrowDown', 'i')
  await alice.page.keyboard.insertText('X')
  await press(alice, 'Escape', 'u', 'i')
  await alice.page.keyboard.insertText('X')
  await expectText([alice], 'emoji.typ', 'abcXd\nX🙂')
})

test("vim's . repeats only what you typed, not a colleague", async ({ startSession }) => {
  const people = await startSession({ 'main.typ': 'one\ntwo\nthree' }, 'Alice', 'Bob')
  const [alice, bob] = people
  await alice.useVim()
  await Promise.all(people.map((person) => person.open('main.typ')))
  await clickAt(alice, 1, 1)
  await press(alice, 'A')
  await alice.type('x')
  await bob.typeAtEndOf(3, ' more')
  await expect.poll(() => alice.text()).toBe('onex\ntwo\nthree more')
  await alice.type('y')
  await press(alice, 'Escape', 'j', '.')
  await expectText(people, 'main.typ', 'onexy\ntwoxy\nthree more')
})
