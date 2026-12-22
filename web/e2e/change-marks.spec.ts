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
  await alice.page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name: 'main.typ' }).click({ button: 'right' })
  await alice.page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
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
  await expect.poll(() => alice.markedLines()).toEqual(['1 changed', '2 added', '4 changed', '4 removedBelow'])
})

test('a paste too long to compare line by line is still taken, and marked', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Heading' }, 'Alice')
  await alice.open('main.typ')
  await alice.goToEndOf(1)
  const pasted = `\n\n${Array.from({ length: 250 }, (_, i) => `Line ${i}`).join('\n')}`
  await alice.page.locator('.cm-content').evaluate((content, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, pasted)
  await expect.poll(() => alice.savedText('main.typ')).toBe(`Heading${pasted}`)
  const marks = await alice.markedLines()
  expect(marks.length).toBeGreaterThan(10)
  expect(marks.every((mark) => mark.endsWith(' added'))).toBe(true)
})
