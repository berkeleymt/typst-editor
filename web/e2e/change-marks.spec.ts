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
  await expect(alice.page.locator('.cm-diff-added .cm-diff-word')).toHaveText(' more')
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
  await alice.deleteLastCharacters(3, 1)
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
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['B1', 'B2', 'B3', 'Gone'], after: ['New'] })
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

test('deleted lines in an open change can be selected and copied, and typing leaves them alone', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\n' }, 'Alice', 'Bob')
  const { page } = alice
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.deleteLastCharacters(3, '\nTwo\nThree'.length)
  await alice.clickMark(1)
  const old = page.locator('.cm-line.cm-diff-removed')
  await expect(old).toHaveText(['Two', 'Three'])
  const copied = async () => {
    await page.keyboard.press('ControlOrMeta+c')
    return page.evaluate(() => navigator.clipboard.readText())
  }

  // With the keyboard, from the line above.
  await alice.goToEndOf(1)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+End')
  // Someone else typing leaves the selection alone.
  await bob.typeAtEndOf(3, '!')
  await expect(alice.content).toContainText('Five!')
  expect(await copied()).toBe('Two\nThree')

  for (const key of ['x', 'Backspace', 'Enter']) await page.keyboard.press(key)
  await expect(old).toHaveText(['Two', 'Three'])
  await expect.poll(() => alice.savedText('main.typ')).toBe('One\nFour\nFive!\n')

  // With the mouse.
  await old.first().dblclick({ position: { x: 12, y: 10 } })
  expect(await copied()).toBe('Two')

  // Only the text that is there comes along from a selection that has some of it.
  await page.keyboard.press('ControlOrMeta+a')
  expect(await copied()).toBe('One\nFour\nFive!\n')
})

test('Escape closes the open changes of a file', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\nthree\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  expect((await page.context().request.put(`${alice.session.api}/files/main.typ`, { data: 'one!\ntwo\nthree!\n' })).ok()).toBe(true)
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '3 changed'])
  await alice.goToEndOf(2)
  const removed = page.locator('.cm-line.cm-diff-removed')
  const openBoth = async () => {
    await page.keyboard.press("ControlOrMeta+Shift+'")
    await expect(removed).toHaveText(['one', 'three'])
  }

  await openBoth()
  await page.keyboard.press('Escape')
  await expect(removed).toHaveCount(0)

  // From a selection in the removed text too.
  await openBoth()
  await removed.first().dblclick()
  await page.keyboard.press('Escape')
  await expect(removed).toHaveCount(0)

  await openBoth()
  await page.getByRole('button', { name: 'Revert' }).first().focus()
  // Its tooltip is closed first.
  await expect(page.getByRole('tooltip')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(removed).toHaveCount(0)
  await expect(alice.content).toBeFocused()

  // Find is closed first.
  await openBoth()
  await page.keyboard.press('Control+f')
  await page.locator('.cm-line').first().click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-search')).toHaveCount(0)
  await expect(removed).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(removed).toHaveCount(0)

  // Vim leaves its mode first.
  await alice.toggleVim()
  await alice.content.click()
  for (const mode of ['i', 'v']) {
    await openBoth()
    await page.keyboard.press(mode)
    await page.keyboard.press('Escape')
    await expect(removed).toHaveCount(2)
    await page.keyboard.press('Escape')
    await expect(removed).toHaveCount(0)
  }
})

test('Escape leaves changes open where they are open at first', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'one\ntwo\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, '!')
  const panel = await alice.openChanges()
  await panel.getByRole('row', { name: 'main.typ', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('textbox', { name: 'Uncommitted changes' })).toBeVisible()
  const removed = page.locator('.cm-line.cm-diff-removed')
  await removed.click()
  await page.keyboard.press('Escape')
  await expect(removed).toHaveText(['one'])
})

test('duplicating and deleting lines around a removed one leaves it out', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'a1\na2\na3\na4\n' }, 'Alice')
  const { page } = alice
  const start = 'a1\na3\na4\n'
  await alice.open('a.typ')
  expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: start })).ok()).toBe(true)
  await alice.clickMark(1)
  const removed = page.locator('.cm-line.cm-diff-removed')
  await expect(removed).toHaveText(['a2'])
  const goTo = (text: string) => alice.content.locator('.cm-line').filter({ hasText: text }).first().click()
  const saved = (text: string) => expect.poll(() => alice.savedText('a.typ')).toBe(text)
  const undo = async () => {
    await page.keyboard.press('ControlOrMeta+z')
    await saved(start)
    await expect(removed).toHaveText(['a2'])
  }

  for (const key of ['ArrowDown', 'ArrowUp']) {
    await goTo('a1')
    await page.keyboard.press('Home')
    for (const more of ['ArrowDown', 'ArrowDown', 'End']) await page.keyboard.press(`Shift+${more}`)
    await page.keyboard.press(`Shift+Alt+${key}`)
    await saved('a1\na3\na1\na3\na4\n')
    await undo()
  }

  await goTo('a2')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Shift+Alt+ArrowDown')
  await saved('a1\na3\na3\na4\n')
  await undo()

  await goTo('a1')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na1\na3\na4\n')
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na1\na1\na3\na4\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('a1\na1\na3\na4\n')
  await undo()

  // Selected from the end of a line, only that place is left.
  await goTo('a1')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na1\na3\na4\n')
  await page.keyboard.type('X')
  await saved('a1X\na1\na3\na4\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('a1\na1\na3\na4\n')
  await undo()

  // Whole lines, with a cursor in the line below them.
  await goTo('a1')
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await removed.click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na1\na3\na4\n')
  await page.keyboard.type('X')
  await saved('X\na1\na3\na4\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('a1\na1\na3\na4\n')
  await undo()

  await removed.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await alice.content.locator('.cm-line').filter({ hasText: 'a3' }).click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na3\na3\na4\n')
  await page.keyboard.type('X')
  await saved('a1\na3X\na3\na4\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('a1\na3\na3\na4\n')
  await undo()

  // A cursor of its own in the removed line stays there.
  await goTo('a1')
  await page.keyboard.press('Home')
  await removed.click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Shift+Alt+ArrowUp')
  await saved('a1\na1\na3\na4\n')
  await page.keyboard.type('X')
  await saved('Xa1\na1\na3\na4\n')
  await page.keyboard.press('ControlOrMeta+z')
  await saved('a1\na1\na3\na4\n')
  await undo()

  await goTo('a3')
  await page.keyboard.press('ControlOrMeta+Shift+k')
  await saved('a1\na4\n')
  await undo()
})

test('a whole line that was duplicated down stays selected with its line break', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'a1\na2\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  await alice.goToEndOf(1)
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+Alt+ArrowDown')
  await expect.poll(() => alice.savedText('a.typ')).toBe('a1\na1\na2\n')
  await page.keyboard.press('Backspace')
  await expect.poll(() => alice.savedText('a.typ')).toBe('a1\na2\n')
})

test('duplicating a blank line below a removed one leaves that out', async ({ startSession }) => {
  const [alice] = await startSession({ 'a.typ': 'a1\na2\n\na3\n' }, 'Alice')
  const { page } = alice
  await alice.open('a.typ')
  expect((await page.context().request.put(`${alice.session.api}/files/a.typ`, { data: 'a1\n\na3\n' })).ok()).toBe(true)
  await alice.clickMark(1)
  const removed = page.locator('.cm-line.cm-diff-removed')
  for (const [key, after] of [['ArrowDown', 'a1\n\n\na3\n'], ['ArrowUp', 'a1\n\n\n\na3\n']]) {
    await removed.click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press(`Shift+Alt+${key}`)
    await expect.poll(() => alice.savedText('a.typ')).toBe(after)
  }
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
  await alice.clickMark(1)
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['Five'], after: ['Five!?'] })
  // The others stay as they are.
  await alice.clickMark(1)
  await expect.poll(() => alice.openedChange()).toEqual({ before: ['One', 'Five'], after: ['One!', 'Five!?'] })
})

test('the cursor stays beside the text of a removed line, and jumps come back to the right one', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\nSix', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.useVim()
  await alice.open('main.typ')
  expect((await page.context().request.put(`${alice.session.api}/files/main.typ`, { data: 'One\nFour\nFive\nSix' })).ok()).toBe(true)
  await alice.clickMark(1)
  const removed = page.locator('.cm-line.cm-diff-removed')
  await expect(removed).toHaveText(['Two', 'Three'])

  await alice.toggleVim()
  await removed.first().click()
  for (const key of ['Home', 'Shift+End', 'ArrowRight']) await page.keyboard.press(key)
  // The preview goes by this place too, so it is one in the current text.
  await expect(page.getByText('Ln 2, Col 1', { exact: true })).toBeVisible()
  const left = async () => Math.round((await page.locator('.cm-cursor-primary').boundingBox())!.x)
  const atEnd = await left()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(left).toBeLessThan(atEnd)
  expect(atEnd - (await left())).toBeLessThan(20)
  await alice.toggleVim()

  // Its changes are closed again when it comes back.
  const files = page.getByRole('treegrid')
  for (const path of ['other.typ', 'main.typ']) {
    await files.getByRole('row', { name: path }).click()
    await expect(page).toHaveURL(new RegExp(path))
    await expect(page.locator('.cm-line').first()).toHaveText(path === 'main.typ' ? 'One' : 'Other')
  }
  await alice.clickMark(1)
  await expect(removed).toHaveCount(2)
  await page.locator('.cm-line').filter({ hasText: 'Five' }).click()
  await page.keyboard.press('Control+o')
  await expect(page).toHaveURL(/other\.typ/)
  await page.keyboard.press('Control+i')
  await expect(page.locator('.cm-activeLine')).toHaveText('Five')
})
