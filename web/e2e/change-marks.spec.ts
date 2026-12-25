import { expect, test } from './support/fixtures.ts'

test('lines that differ from the default branch are marked while editing', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\n', 'other.typ': 'Other\n' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  expect(await alice.markedLines()).toEqual([])

  await alice.typeAtEndOf(1, '!')
  await alice.typeAtEndOf(2, '\nNew')
  await alice.deleteLastCharacters(5, '\nFour'.length)
  // One!, Two, New, Three, Five
  for (const person of [alice, bob]) await expect.poll(() => person.markedLines()).toEqual(['1 changed', '3 added', '5 removed'])

  await alice.deleteLastCharacters(1, 1)
  await expect.poll(() => alice.markedLines()).toEqual(['3 added', '5 removed'])

  // Still compared with the default branch after coming back, and under a new name.
  await alice.seesSaved()
  await alice.page.reload()
  await expect.poll(() => alice.markedLines()).toEqual(['3 added', '5 removed'])
  await alice.chooseForFile('main.typ', 'Rename')
  await alice.page.getByLabel('New name').fill('moved.typ')
  await alice.page.keyboard.press('Enter')
  await expect(alice.page).toHaveURL(/moved\.typ/)
  await expect.poll(() => alice.markedLines()).toEqual(['3 added', '5 removed'])

  await alice.commit('Lines')
  for (const person of [alice, bob]) await expect.poll(() => person.markedLines()).toEqual([])
})

test('a changed line is told apart from lines added or removed next to it', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour' }, 'Alice')
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!\nNew')
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '2 added'])

  await alice.deleteLastCharacters(5, '\nFour'.length)
  await alice.typeAtEndOf(4, '!')
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '2 added', '4 changed'])
})

test('a paste too long to compare line by line is still taken, and marked', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Heading' }, 'Alice')
  await alice.open('main.typ')
  await alice.goToEndOf(1)
  const pasted = `\n\n${Array.from({ length: 250 }, (_, i) => `Line ${i}`).join('\n')}`
  await alice.paste(pasted)
  await expect.poll(() => alice.savedText('main.typ')).toBe(`Heading${pasted}`)
  const marks = await alice.markedLines()
  expect(marks.length).toBeGreaterThan(10)
  expect(marks.every((mark) => mark.endsWith(' added'))).toBe(true)
})

test('clicking a mark shows the change, and reverting it leaves the others', async ({ startSession }) => {
  const original = 'One\nTwo\nThree\nFour\nFive\nSix'
  const [alice, bob] = await startSession({ 'main.typ': original }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  const revert = alice.page.getByRole('group', { name: 'Change' }).getByRole('button', { name: 'Revert' })
  await alice.typeAtEndOf(1, ' more')
  await alice.typeAtEndOf(2, '\nNew')
  await alice.deleteLastCharacters(5, '\nFour'.length)
  await alice.deleteLastCharacters(6, '\nSix'.length)
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '3 added', '5 removed', '5 removedBelow'])

  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['One'], after: ['One more'] })
  await expect(alice.page.locator('.cm-newText')).toHaveText(' more')
  await alice.clickMark(1)
  await expect(revert).toBeHidden()

  // Follows what others type in it, and closes when that puts it back.
  await alice.clickMark(1)
  await bob.typeAtEndOf(1, '!')
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One'], after: ['One more!'] })
  await bob.deleteLastCharacters(1, ' more!'.length)
  await expect(revert).toBeHidden()

  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: [], after: ['New'] })
  await revert.click()
  await expect(revert).toBeHidden()
  await expect.poll(() => bob.text()).toBe('One\nTwo\nThree\nFive')
  await alice.undo()
  await expect.poll(() => bob.text()).toBe('One\nTwo\nNew\nThree\nFive')
  await alice.clickMark(1)
  await revert.click()

  await alice.clickMark(2)
  expect(await alice.openedChange()).toEqual({ before: ['Six'], after: [] })
  await revert.click()
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['Four'], after: [] })
  await revert.click()
  await expect.poll(() => bob.text()).toBe(original)
  await expect.poll(() => alice.savedText('main.typ')).toBe(original)
  expect(await alice.markedLines()).toEqual([])
})

test('reverting the last change puts the final newline back too', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.deleteLastCharacters(3, '\nTwo\n'.length)
  await alice.clickMark(1)
  await alice.page.getByRole('button', { name: 'Revert' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\nTwo\n')
})

test('reverting at the end of the file leaves blank lines alone', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\n\n', 'gone.typ': 'One\nTwo\n\n' }, 'Alice')
  const revert = alice.page.getByRole('button', { name: 'Revert' })
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.typeAtEndOf(4, 'Extra')
  await alice.clickMark(2)
  expect(await alice.openedChange()).toEqual({ before: [], after: ['Extra'] })
  await revert.click()
  await expect.poll(() => alice.savedText('main.typ')).toBe('One!\nTwo\n\n')
  expect(await alice.markedLines()).toEqual(['1 changed'])

  await alice.open('gone.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.deleteLastCharacters(4, 2)
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '2 removedBelow'])
  await alice.clickMark(2)
  expect(await alice.openedChange()).toEqual({ before: [''], after: [] })
  await revert.click()
  await expect.poll(() => alice.savedText('gone.typ')).toBe('One!\nTwo\n\n')
})

test('changes with one blank line between them are one', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\n\nTwo\n\nThree\nFour\nFive\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.typeAtEndOf(3, '!')
  await alice.typeAtEndOf(6, '!')
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '2 changed', '3 changed', '6 changed'])
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['One', '', 'Two'], after: ['One!', '', 'Two!'] })
  await alice.page.getByRole('button', { name: 'Revert' }).click()
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\n\nTwo\n\nThree\nFour!\nFive\n')
})

test('an open change stays open while any of it is left', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.typeAtEndOf(2, '!')
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['One', 'Two'], after: ['One!', 'Two!'] })
  await alice.deleteLastCharacters(1, 1)
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['Two'], after: ['Two!'] })
})

test('fewer lines in place of others are marked as one change, apart from lines deleted after them', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'A\nB1\nB2\nB3\nKept\nGone\nEnd' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.deleteLastCharacters(6, '\nGone'.length)
  await alice.deleteLastCharacters(4, 'B1\nB2\nB3'.length)
  await alice.typeAtEndOf(2, 'New')
  await expect.poll(() => alice.markedLines()).toEqual(['2 changed', '4 removed'])
  await page.keyboard.press("Control+'")
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['B1', 'B2', 'B3'], after: ['New'] })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press("Control+'")
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['Gone'], after: [] })
})

test('typing deleted lines back closes only their change', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'A\nB\nB2\nC\nD\nE\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.deleteLastCharacters(3, '\nB\nB2'.length)
  await alice.deleteLastCharacters(3, '\nD'.length)
  await expect.poll(() => alice.markedLines()).toEqual(['2 removed', '3 removed'])
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['B', 'B2'], after: [] })
  await alice.typeAtEndOf(1, '\nB')
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['B2'], after: [] })
  await alice.typeAtEndOf(2, '\nB2')
  await expect.poll(() => alice.openedChange()).toEqual({ before: [], after: [] })
  await expect.poll(() => alice.markedLines()).toEqual(['5 removed'])
})

test('the original lines in an open change can be selected and copied', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\n' }, 'Alice', 'Bob')
  const { page } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await alice.open('main.typ')
  await bob.open('main.typ')
  await bob.typeAtEndOf(5, '!')
  await expect(alice.content).toContainText('Five!')
  await alice.deleteLastCharacters(3, '\nTwo\nThree'.length)
  await alice.clickMark(1)
  const old = page.locator('.cm-oldLine')
  await expect(old).toHaveText(['Two', 'Three'])
  const edge = async (n: number, side: 'left' | 'right') => {
    const box = await old.nth(n).evaluate((line) => {
      const range = document.createRange()
      range.selectNodeContents(line)
      const { left, right, top, height } = range.getBoundingClientRect()
      return { left, right, y: top + height / 2 }
    })
    return [box[side], box.y] as const
  }
  /** Drags across the first two of the lines. */
  const select = async (expected: string) => {
    await page.mouse.move(...(await edge(0, 'left')))
    await page.mouse.down()
    await page.mouse.move(...(await edge(1, 'right')), { steps: 5 })
    await page.mouse.up()
    expect(await page.evaluate(() => String(getSelection()).trim())).toBe(expected)
  }
  await page.waitForTimeout(300)
  await select('Two\nThree')
  // Someone else typing leaves the selection alone.
  await bob.typeAtEndOf(3, '!')
  await expect(alice.content).toContainText('Five!!')
  await page.keyboard.press('ControlOrMeta+c')
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe('Two\nThree')

  // The cursor is elsewhere, so keys must not edit there.
  const text = await alice.text()
  for (const key of ['ArrowLeft', 'Backspace', 'Delete', 'Enter', 'x', 'ControlOrMeta+a', 'Backspace']) await page.keyboard.press(key)
  expect(await alice.text()).toBe(text)

  await page.keyboard.press('Escape')
  await expect(old).toHaveCount(0)
  await page.keyboard.type('?')
  await expect(alice.content).toContainText('One?')

  await alice.clickMark(1)
  await old.last().click()
  await page.keyboard.type('?')
  await expect(alice.content).toContainText('One??')

  // Typing reaches the text again after closing it from its bar, too.
  await select('One\nTwo')
  await page.locator('.cm-oldBar').click()
  await expect(old).toHaveCount(0)
  await page.keyboard.type('?')
  await expect(alice.content).toContainText('One???')
})

test('original lines stay selected while someone else edits the lines that replaced them', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Start\nred green blue\nEnd\n' }, 'Alice', 'Bob')
  const { page } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await alice.open('main.typ')
  await bob.open('main.typ')
  await alice.deleteLastCharacters(2, 'blue'.length)
  await alice.typeAtEndOf(2, 'pink')
  await expect(bob.content).toContainText('pink')
  await alice.clickMark(1)
  const old = page.locator('.cm-oldLine')
  await expect(old).toHaveText('red green blue')
  await expect(page.locator('.cm-oldText')).toHaveText('blue')
  await old.dblclick({ position: { x: 45, y: 10 } })
  const selected = () => page.evaluate(() => String(getSelection()).trim())
  expect(await selected()).toBe('green')

  // Too little is the same now for the words that differ to be picked out, so the lines are drawn again.
  await bob.deleteLastCharacters(2, 'green pink'.length)
  await expect(page.locator('.cm-oldText')).toHaveCount(0)
  expect(await selected()).toBe('green')
  await page.keyboard.press('ControlOrMeta+c')
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe('green')

  // Closing it from afar gives the text the focus back.
  await bob.typeAtEndOf(2, 'green blue')
  await expect(old).toHaveCount(0)
  await page.keyboard.type('!')
  await expect(alice.content).toContainText('!')
})

test('Escape closes an open change', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  const opened = { before: ['one'], after: ['one!'] }
  const closed = { before: [], after: [] }

  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await alice.clickMark(1)
  await expect.poll(() => alice.openedChange()).toEqual(opened)
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.openedChange()).toEqual(closed)

  await alice.clickMark(1)
  await page.getByRole('button', { name: 'Revert' }).focus()
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.openedChange()).toEqual(closed)

  // Find is closed first.
  await alice.clickMark(1)
  await page.keyboard.press('Control+f')
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-search')).toHaveCount(0)
  expect(await alice.openedChange()).toEqual(opened)
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.openedChange()).toEqual(closed)

  await alice.toggleVim()
  await alice.clickMark(1)
  await page.keyboard.press('i')
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.openedChange()).toEqual(opened)
  await page.keyboard.press('Escape')
  await expect.poll(() => alice.openedChange()).toEqual(closed)
})

test('an open change closes when the default branch gets it too', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'A\nB\nB2\nC\nD\nE\n' }, 'Alice')
  await alice.open('main.typ')
  await alice.deleteLastCharacters(3, '\nB\nB2'.length)
  await alice.typeAtEndOf(3, '!')
  await expect.poll(() => alice.markedLines()).toEqual(['2 removed', '3 changed'])
  await alice.clickMark(1)
  expect(await alice.openedChange()).toEqual({ before: ['B', 'B2'], after: [] })
  server.push(alice.session.repo, { 'main.typ': 'A\nC\nD\nE\n' })
  await expect.poll(() => alice.markedLines()).toEqual(['3 changed'])
  expect(await alice.openedChange()).toEqual({ before: [], after: [] })
})

test('with every change open, each is closed, reverted and followed on its own', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\nSix\nSeven\n' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  for (const line of [1, 3, 5, 7]) await alice.typeAtEndOf(line, '!')
  const changes = alice.page.getByRole('group', { name: 'Change' })
  await alice.page.keyboard.press("ControlOrMeta+Shift+'")
  await expect(changes).toHaveCount(4)

  await changes.nth(1).getByRole('button', { name: 'Revert' }).click()
  await expect.poll(() => bob.text()).toBe('One!\nTwo\nThree\nFour\nFive!\nSix\nSeven!\n')
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One', 'Five', 'Seven'], after: ['One!', 'Five!', 'Seven!'] })
  await changes.nth(2).getByRole('button', { name: 'Close' }).click()
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One', 'Five'], after: ['One!', 'Five!'] })
  await bob.typeAtEndOf(5, '?')
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One', 'Five'], after: ['One!', 'Five!?'] })
  await alice.page.locator('.cm-oldBar').first().click()
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['Five'], after: ['Five!?'] })
  // A mark shows its change alone.
  await alice.clickMark(1)
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One'], after: ['One!'] })
})
