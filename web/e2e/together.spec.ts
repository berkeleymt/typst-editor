/** Several people in one session: whatever happens, everyone ends up with the same text. */
import { expect, expectText, LOADING, type Person, test } from './support/fixtures.ts'

// `test.fail` marks a known bug: once it is fixed the test fails until it is made a plain `test`.

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
}

/** Drops everything this page sends from its next edit on. Gives what waits until that edit is dropped. */
async function loseEdits({ page }: Person) {
  await page.evaluate(() => {
    const { send } = WebSocket.prototype
    Object.assign(window, { sendAgain: () => (WebSocket.prototype.send = send) })
    WebSocket.prototype.send = function (data) {
      // 2 is an edit. Nothing after them gets through either.
      if (data instanceof Uint8Array && data[0] === 2) document.documentElement.dataset.lostEdit = ''
      if (document.documentElement.dataset.lostEdit === undefined) send.call(this, data)
    }
  })
  // Not a promise in the page: Chrome can garbage-collect one while Playwright waits for it.
  return () => expect.poll(() => page.evaluate(() => document.documentElement.dataset.lostEdit)).toBe('')
}

test('typing at the same time reaches everyone', async ({ startSession }) => {
  const people = await startSession(FILES, 'Alice', 'Bob', 'Carol')
  await Promise.all(people.map((p) => p.open('main.typ')))
  await Promise.all(people.map((p, i) => p.typeAtEndOf(i + 1, ` from ${p.name}`)))
  await expectText(people, 'main.typ', 'Alpha from Alice\nBravo from Bob\nCharlie from Carol')
})

test('typing in the same place at the same time converges', async ({ startSession }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await Promise.all([alice.typeAtEndOf(1, 'aaaaaaaaaa'), bob.typeAtEndOf(1, 'bbbbbbbbbb')])
  // Whose letters come first is up to Yjs; none may be lost.
  const letters = (text: string) => [...text.split('\n')[0].slice('Alpha'.length)].sort().join('')
  await expect.poll(async () => letters(await alice.text())).toBe('aaaaaaaaaabbbbbbbbbb')
  await expectText(people, 'main.typ', await alice.text())
})

test('deleting text removes it for everyone, and for whoever comes later', async ({ startSession }) => {
  const [alice, bob, carol] = await startSession(FILES, 'Alice', 'Bob', 'Carol')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.deleteLastCharacters(2, 3)
  await expectText([alice, bob], 'main.typ', 'Alpha\nBr\nCharlie')
  await carol.open('main.typ')
  await expectText([carol], 'main.typ', 'Alpha\nBr\nCharlie')
})

for (const keys of ['normal', 'vim']) {
  test(`undo and redo touch only your own edits (${keys} keys)`, async ({ startSession }) => {
    const people = await startSession(FILES, 'Alice', 'Bob')
    const [alice, bob] = people
    if (keys === 'vim') await alice.useVim()
    await Promise.all(people.map((p) => p.open('main.typ')))
    await Promise.all([alice.insertAtEndOf(1, ' one'), bob.typeAtEndOf(3, ' two')])
    await expectText(people, 'main.typ', 'Alpha one\nBravo\nCharlie two')
    await alice.undo()
    await expectText(people, 'main.typ', 'Alpha\nBravo\nCharlie two')
    // Nothing of hers is left to undo.
    await alice.undo()
    await bob.typeAtEndOf(2, ' three')
    await expectText(people, 'main.typ', 'Alpha\nBravo three\nCharlie two')
    await alice.redo()
    await expectText(people, 'main.typ', 'Alpha one\nBravo three\nCharlie two')
  })

  test(`undo and redo still work after switching files and back (${keys} keys)`, async ({ startSession }) => {
    const people = await startSession(FILES, 'Alice', 'Bob')
    const [alice, bob] = people
    if (keys === 'vim') await alice.useVim()
    await Promise.all(people.map((p) => p.open('main.typ')))
    await alice.insertAtEndOf(1, ' one')
    await expect.poll(() => bob.text()).toBe('Alpha one\nBravo\nCharlie')
    await alice.switchTo('other.typ')
    await bob.typeAtEndOf(3, ' two')
    await alice.switchTo('main.typ')
    await expectText(people, 'main.typ', 'Alpha one\nBravo\nCharlie two')
    await alice.undo()
    await expectText(people, 'main.typ', 'Alpha\nBravo\nCharlie two')
    await alice.redo()
    await expectText(people, 'main.typ', 'Alpha one\nBravo\nCharlie two')
  })
}

test("undo still works after a look at the file's history", async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.open('main.typ')
  await alice.insertAtEndOf(2, ' typed')
  await expectText([alice], 'main.typ', 'Alpha\nBravo typed\nCharlie')
  await alice.page.getByRole('button', { name: 'File history' }).click()
  const commit = alice.page.getByRole('row', { name: 'Change main.typ, other.typ' })
  await commit.click()
  await alice.page.getByRole('link', { name: 'Open changes' }).click()
  await alice.page.getByRole('tab', { name: /^main.typ/ }).click()
  await alice.goToEndOf(2)
  await alice.undo()
  await expectText([alice], 'main.typ', FILES['main.typ'])
})

test('undo still works after a colleague renames the file', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.insertAtEndOf(1, ' mine')
  await bob.typeAtEndOf(2, ' yours')
  await expectText([alice, bob], 'main.typ', 'Alpha mine\nBravo yours\nCharlie')
  await bob.rename('main.typ', 'moved.typ')
  for (const { page } of [alice, bob]) {
    await expect(page).toHaveURL(/moved\.typ/)
    await expect(page.getByRole('tab', { name: /moved\.typ/ })).toBeVisible()
    await expect(page.locator('.cm-content')).toBeVisible()
  }
  await alice.undo()
  await expectText([alice, bob], 'moved.typ', 'Alpha\nBravo yours\nCharlie')
  await alice.redo()
  await expectText([alice, bob], 'moved.typ', 'Alpha mine\nBravo yours\nCharlie')
})

test('typing in a file with Windows line endings saves it where it was typed', async ({ startSession }) => {
  const people = await startSession({ 'main.typ': 'Alpha\r\nBravo\r\nCharlie\r\nDelta' }, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(3, ' one')
  await bob.typeAtEndOf(4, ' two')
  const typed = 'Alpha\nBravo\nCharlie one\nDelta two'
  for (const person of people) await expect.poll(() => person.text()).toBe(typed)
  await expect.poll(() => alice.savedText('main.typ')).toBe(typed.replaceAll('\n', '\r\n'))
})

test('leaving a file takes your cursor out of it', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.typeAtEndOf(1, ' one')
  const cursors = bob.page.locator('.cm-colleague')
  await expect(cursors).toHaveCount(1)
  await alice.switchTo('other.typ')
  await expect(cursors).toHaveCount(0)
  await alice.switchTo('main.typ')
  await alice.typeAtEndOf(1, '!')
  await expect(cursors).toHaveCount(1)
})

test('everyone sees each other\'s cursors again right after a reconnect', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.goToEndOf(1)
  await bob.goToEndOf(2)
  const seenBy = (person: typeof alice) => person.page.locator('.cm-colleague')
  await expect(seenBy(alice)).toHaveCount(1)
  await expect(seenBy(bob)).toHaveCount(1)
  await bob.goOffline()
  await expect(seenBy(alice)).toHaveCount(0)
  await expect(seenBy(bob)).toHaveCount(0)
  await bob.goOnline()
  // Nobody moves. Cursors are also announced every 15 seconds or so, which is too late.
  await expect(seenBy(bob)).toHaveCount(1, { timeout: 5_000 })
  await expect(seenBy(alice)).toHaveCount(1, { timeout: 5_000 })
})

test('switching vim keys on or off keeps one undo history', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.open('main.typ')
  await alice.insertAtEndOf(1, ' one')
  await alice.toggleVim()
  await alice.goToEndOf(1)
  await alice.page.keyboard.press('A')
  await alice.page.keyboard.insertText(' two')
  await alice.page.keyboard.press('Escape')
  await alice.toggleVim()
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alpha one\nBravo\nCharlie')
  await alice.toggleVim()
  await alice.content.press('u')
  await expectText([alice], 'main.typ', 'Alpha\nBravo\nCharlie')
})

test('each vim change is its own undo step', async ({ startSession }) => {
  const [alice] = await startSession(FILES, 'Alice')
  await alice.useVim()
  await alice.open('main.typ')
  await alice.goToEndOf(1)
  for (const key of ['x', 'x', '0', 'c', 'w']) await alice.page.keyboard.press(key)
  // However long the pauses are.
  await alice.page.waitForTimeout(700)
  await alice.page.keyboard.type('Be')
  await alice.page.waitForTimeout(700)
  await alice.page.keyboard.type('ta')
  await alice.page.keyboard.press('Escape')
  await expectText([alice], 'main.typ', 'Beta\nBravo\nCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alp\nBravo\nCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alph\nBravo\nCharlie')

  // Moving the cursor while typing starts a new one.
  await alice.page.keyboard.type('Aone')
  await alice.page.keyboard.press('ArrowLeft')
  await alice.page.keyboard.type('two')
  await alice.page.keyboard.press('Escape')
  await expectText([alice], 'main.typ', 'Alphontwoe\nBravo\nCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alphone\nBravo\nCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alph\nBravo\nCharlie')

  // So does going to a line.
  await alice.page.keyboard.type('Aone')
  await alice.page.keyboard.press('Control+g')
  await alice.page.getByLabel('Go to line').fill('3')
  await alice.page.keyboard.press('Enter')
  await alice.page.keyboard.type('two')
  await alice.page.keyboard.press('Escape')
  await expectText([alice], 'main.typ', 'Alphone\nBravo\ntwoCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alphone\nBravo\nCharlie')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alph\nBravo\nCharlie')
})

test('clicking in the preview while typing with vim keys starts a new undo step', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Alpha\n\nBravo' }, 'Alice')
  await alice.useVim()
  await alice.open('main.typ')
  const bravo = alice.preview.getByText('Bravo')
  await expect(bravo).toBeAttached(LOADING)
  await alice.goToEndOf(1)
  await alice.page.keyboard.type('Aone')
  await expect(alice.preview.getByText('Alphaone')).toBeAttached()
  const box = (await bravo.boundingBox())!
  await alice.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(alice.page.locator('.cm-activeLine')).toContainText('Bra')
  await alice.page.keyboard.type('two')
  await alice.page.keyboard.press('Escape')
  await expect.poll(() => alice.text()).toMatch(/^Alphaone\n\n(?=.*two).+$/)
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alphaone\n\nBravo')
  await alice.undo()
  await expectText([alice], 'main.typ', 'Alpha\n\nBravo')
})

for (const command of ['q', 'wq']) {
  test(`:${command} closes the file`, async ({ startSession }) => {
    const [alice] = await startSession(FILES, 'Alice')
    await alice.useVim()
    await alice.open('main.typ')
    await alice.typeAtEndOf(1, ' one')
    await alice.page.keyboard.type(`:${command}`)
    await alice.page.keyboard.press('Enter')
    await expect(alice.page.getByText('No file open')).toBeVisible()
    await alice.open('main.typ')
    await expectText([alice], 'main.typ', 'Alpha one\nBravo\nCharlie')
  })
}

test('edits made offline merge with everyone else\'s on reconnecting', async ({ startSession }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await bob.goOffline()
  await bob.deleteLastCharacters(1, 2)
  await bob.typeAtEndOf(3, ' offline')
  await alice.typeAtEndOf(2, ' online')
  await expectText([alice], 'main.typ', 'Alpha\nBravo online\nCharlie')
  expect(await bob.text()).toBe('Alp\nBravo\nCharlie offline')
  await bob.goOnline()
  await expectText(people, 'main.typ', 'Alp\nBravo online\nCharlie offline')
})

test('a silent network drop shows as offline, and everything merges once it is over', async ({ startSession }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  bob.network.goSilent()
  await bob.typeAtEndOf(1, ' silent')
  await alice.typeAtEndOf(2, ' meanwhile')
  await bob.seesOffline(60_000)
  await bob.typeAtEndOf(3, ' offline')
  await expectText([alice], 'main.typ', 'Alpha\nBravo meanwhile\nCharlie')
  bob.network.recover()
  await expectText(people, 'main.typ', 'Alpha silent\nBravo meanwhile\nCharlie offline')
})

test('a server crash loses nothing, and editing carries on', async ({ startSession, server }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(1, ' before')
  await expect.poll(() => bob.text()).toBe('Alpha before\nBravo\nCharlie')
  await server.kill()
  await bob.typeAtEndOf(2, ' during')
  await server.start()
  await expectText(people, 'main.typ', 'Alpha before\nBravo during\nCharlie')
  await alice.deleteLastCharacters(3, 4)
  await expectText(people, 'main.typ', 'Alpha before\nBravo during\nCha')
})

test('a server crash right after a burst of typing loses none of it', async ({ startSession, server }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.goToEndOf(1)
  // The server saves early once 200 edits are waiting.
  await alice.type('x'.repeat(200))
  const typed = `Alpha${'x'.repeat(200)}\nBravo\nCharlie`
  await expect.poll(() => bob.text()).toBe(typed)
  await server.kill()
  await server.start()
  await bob.typeAtEndOf(3, ' after')
  await expectText(people, 'main.typ', `${typed} after`)
})

test('offline edits survive a restart and a commit of another file', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  await server.kill()
  await server.start()
  await alice.typeAtEndOf(1, ' changed')
  await expectText([alice], 'other.typ', 'Other changed')
  await alice.commit('Change the other file')
  await bob.goOnline()
  await expectText([bob], 'main.typ', 'Alpha offline\nBravo\nCharlie')
})

test('a page from before an update asks for a reload, and loses nothing typed there', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  try {
    await server.update()
    const updated = alice.page.getByText('The editor was updated.')
    for (const { page } of [alice, bob]) await expect(page.getByText('The editor was updated.')).toBeVisible()
    await alice.typeAtEndOf(1, ' reloaded')
    await bob.typeAtEndOf(1, ' closed')

    let isAsked = false
    alice.page.on('dialog', (dialog) => {
      isAsked = true
      void dialog.accept()
    })
    await alice.page.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(updated).toHaveCount(0)
    await expectText([alice], 'main.typ', 'Alpha reloaded\nBravo\nCharlie')
    expect(isAsked).toBe(false)
    await alice.typeAtEndOf(1, ' again')
    await expectText([alice], 'main.typ', 'Alpha reloaded again\nBravo\nCharlie')

    await bob.page.close()
    await expect.poll(() => alice.savedText('other.typ')).toBe('Other closed')
  } finally {
    await server.kill()
    await server.start()
  }
})

test('reloading after an update keeps the text typed in a file deleted meanwhile', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  try {
    await server.update()
    await expect(bob.page.getByText('The editor was updated.')).toBeVisible()
    await bob.typeAtEndOf(1, ' unsent')
    await alice.page.reload()
    await alice.remove('main.typ')
    await bob.page.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(bob.page.getByText("Your last edits to main.typ couldn't be sent. The file was deleted.")).toBeVisible()
    expect(await bob.leftoversHere()).toEqual([{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }])
  } finally {
    await server.kill()
    await server.start()
  }
})

test('offline edits sync after moving on to another file', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  await bob.switchTo('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  await bob.switchTo('other.typ')
  await bob.goOnline()
  await expectText([alice], 'main.typ', 'Alpha offline\nBravo\nCharlie')
})

test('offline edits are sent again when the connection drops while they are being sent', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  const lost = await loseEdits(bob)
  await bob.goOnline()
  await lost()
  await bob.goOffline()
  await bob.page.evaluate(() => (window as unknown as { sendAgain: () => void }).sendAgain())
  await bob.goOnline()
  await expectText([alice], 'main.typ', 'Alpha offline\nBravo\nCharlie')
})

test('text typed right before the page loads another file is not lost', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  // What Chrome does when it leaves a page soon after typing, but only now and then.
  const lost = await loseEdits(bob)
  await bob.typeAtEndOf(1, ' new')
  await lost()
  await bob.open('other.typ')
  await expectText([alice], 'main.typ', 'Alpha new\nBravo\nCharlie')
})

const LATE = 'Alpha late\nBravo\nCharlie'
for (const { change, make, isKept } of [
  { change: 'renamed', make: (alice: Person) => alice.rename('main.typ', 'moved.typ'), isKept: (alice: Person) => expect.poll(() => alice.savedText('moved.typ')).toBe(LATE) },
  // Shown to Bob, as for text typed offline.
  { change: 'deleted', make: (alice: Person) => alice.remove('main.typ'), isKept: (_: Person, bob: Person) => expect.poll(() => bob.leftovers()).toEqual([{ path: 'main.typ', text: LATE }]) },
]) {
  test(`text on its way when a colleague ${change} the file is not lost`, async ({ startSession }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    bob.network.goSilent()
    await bob.typeAtEndOf(1, ' late')
    await make(alice)
    bob.network.recover()
    await isKept(alice, bob)
  })
}

test('offline edits in two files follow them when a colleague swaps their names', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'third.typ': 'Third' }, 'Alice', 'Bob')
  await Promise.all([alice.open('third.typ'), bob.open('other.typ')])
  await bob.switchTo('main.typ')
  await bob.goOffline()
  await bob.insertAtEndOf(1, ' one')
  await bob.switchTo('other.typ')
  await bob.insertAtEndOf(1, ' two')
  await alice.rename('main.typ', 'swap.typ')
  await alice.rename('other.typ', 'main.typ')
  await alice.rename('swap.typ', 'other.typ')
  await bob.goOnline()
  await expect.poll(() => alice.savedText('other.typ')).toBe('Alpha one\nBravo\nCharlie')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Other two')
  // Editing carries on under the new names, with its undo history.
  await bob.switchTo('third.typ')
  await bob.switchTo('main.typ')
  await bob.undo()
  await expect.poll(() => alice.savedText('main.typ')).toBe('Other')
})

test('a renamed file stays open and editable while the file list is still loading', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
  // The file list never arrives, as when the connection drops right after the rename.
  await bob.page.route('**/api/w/*/sessions/*', () => {})
  await alice.rename('main.typ', 'moved.typ')
  await bob.typeAtEndOf(1, ' still here')
  await expect.poll(() => alice.savedText('moved.typ')).toBe('Alpha still here\nBravo\nCharlie')
})

for (const place of ['a commit is open', 'only the preview is shown']) {
  test(`a file renamed while ${place} is there under its new name afterwards`, async ({ startSession }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    const { page } = bob
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    if (place === 'a commit is open') {
      await page.getByRole('button', { name: 'File history' }).click()
      await page.getByRole('row', { name: 'Change main.typ, other.typ' }).click()
      await page.getByRole('link', { name: 'Open changes' }).click()
      await expect(page.getByRole('article')).toBeVisible()
    } else {
      await page.getByRole('button', { name: 'Show only the preview' }).click()
      await expect(page.locator('.cm-content')).toBeHidden()
    }
    await alice.rename('main.typ', 'moved.typ')
    if (place === 'a commit is open') await page.getByRole('tab', { name: /moved\.typ/ }).click()
    await expect(page).toHaveURL(/moved\.typ/)
  })
}

/** Types in main.typ while offline, then goes to the list of workspaces without loading a page. */
async function typeOfflineAndLeave(person: Person) {
  const leave = async () => {
    await person.page.evaluate(() => window.history.pushState({}, '', '/'))
    await expect(person.content).toHaveCount(0)
  }
  // Offline, only a page seen before can be shown.
  await leave()
  await person.switchTo('main.typ')
  await person.goOffline()
  await person.typeAtEndOf(1, ' late')
  await leave()
}

test('edits made offline are sent after leaving the session', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await typeOfflineAndLeave(bob)
  await bob.goOnline()
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha late\nBravo\nCharlie')
})

test('coming back to a session offline shows what was typed there', async ({ startSession }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  await typeOfflineAndLeave(bob)
  await bob.switchTo('main.typ')
  await expect.poll(() => bob.text()).toBe('Alpha late\nBravo\nCharlie')
  await bob.goOnline()
  await expect.poll(() => bob.savedText('main.typ')).toBe('Alpha late\nBravo\nCharlie')
})

test('the page says saved again after a colleague deleted a file edited offline', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' lost')
  await alice.remove('main.typ')
  await bob.goOnline()
  await bob.switchTo('other.typ')
  await bob.seesSaved()
})

test('the page says saved when the autosave happened while offline', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.typeAtEndOf(1, ' sent')
  await expect.poll(() => alice.text()).toBe('Alpha sent\nBravo\nCharlie')
  await bob.goOffline()
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha sent\nBravo\nCharlie')
  await bob.goOnline()
  await bob.seesSaved()
})

for (const { back, bring, joined } of [
  { back: 'made again', bring: (alice: Person) => alice.replace('main.typ', 'New'), joined: /^(New offline| offlineNew)$/ },
  { back: 'brought back', bring: (alice: Person) => alice.discard('main.typ'), joined: /^Alpha offline\nBravo\nCharlie$/ },
]) {
  test(`edits made offline to a file that was deleted and ${back} join it, as it is the same file`, async ({ startSession }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    await bob.goOffline()
    await bob.typeAtEndOf(1, ' offline')
    await alice.remove('main.typ')
    await bring(alice)
    await bob.goOnline()
    await expect.poll(() => bob.text()).toMatch(joined)
    await expect.poll(() => alice.savedText('main.typ')).toMatch(joined)
    expect(await bob.leftoversHere()).toEqual([])
  })
}

test('a warning comes before losing edits with the page, and only then', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
  let warnings = 0
  page.on('dialog', (dialog) => {
    warnings++
    void dialog.dismiss()
  })
  const tryToLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  await bob.typeAtEndOf(1, ' sent')
  await bob.seesSaved()
  expect(await tryToLeave()).toBe(true)

  await bob.goOffline()
  expect(await tryToLeave()).toBe(true)
  await bob.type(' unsent')
  expect(await tryToLeave()).toBe(false)
  await page.close({ runBeforeUnload: true })
  await expect.poll(() => warnings).toBe(1)
  await expect.poll(() => bob.text()).toBe('Alpha sent unsent\nBravo\nCharlie')

  await alice.remove('main.typ')
  await bob.goOnline()
  await expect.poll(() => bob.leftoversHere()).toHaveLength(1)
  expect(await tryToLeave()).toBe(false)
  await page.getByRole('button', { name: 'Dismiss' }).click()
  expect(await tryToLeave()).toBe(true)
})

test('a file that was not open yet opens once connected again', async ({ startSession }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.page.evaluate((url) => window.history.pushState({}, '', url), bob.session.page('other.typ'))
  await expect(bob.page.getByText("other.typ opens once you're connected again.")).toBeVisible()
  await bob.goOnline()
  await expect.poll(() => bob.text()).toBe('Other')
})

const LONG = '\nMore'.repeat(60)

test('text from a file renamed before it was deleted is kept', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  await alice.rename('main.typ', 'renamed.typ')
  await expect(bob.page).toHaveURL(bob.session.page('renamed.typ'))
  bob.network.goSilent()
  await bob.typeAtEndOf(1, ' late')
  await alice.remove('renamed.typ')
  bob.network.recover()
  await expect(bob.page.getByRole('tab', { name: 'main.typ' })).toBeVisible()
  await expect.poll(() => bob.leftovers()).toEqual([{ path: 'renamed.typ', text: 'Alpha late\nBravo\nCharlie' }])
})

test('text from a file deleted twice is kept both times', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'main.typ': `First${LONG}` }, 'Alice', 'Bob')
  await bob.open('main.typ')
  const deleteWhileTyping = async () => {
    bob.network.goSilent()
    await bob.typeAtEndOf(1, ' late')
    await alice.remove('main.typ')
    bob.network.recover()
  }
  await deleteWhileTyping()
  await expect.poll(() => bob.leftovers()).toEqual([{ path: 'main.typ', text: `First late${LONG}` }])
  await alice.replace('main.typ', `Second${LONG}`)
  await expect(bob.content).toContainText('Second')
  await deleteWhileTyping()
  await expect
    .poll(() => bob.leftovers())
    .toEqual([
      { path: 'main.typ', text: `First late${LONG}` },
      { path: 'main.typ', text: `Second late${LONG}` },
    ])

  // Two long ones still leave room for the file.
  await bob.page.setViewportSize({ width: 1400, height: 600 })
  await expect(bob.content).toHaveCount(0)
  await alice.replace('main.typ', 'Third')
  await expect(bob.content).toHaveText('Third')
  const height = await bob.page.locator('.cm-editor').evaluate((editor) => editor.getBoundingClientRect().height)
  expect(height).toBeGreaterThan(200)
})

test('"Saved" waits for offline edits in files that are no longer open', async ({ startSession, server }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('other.typ')
  await bob.switchTo('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  await bob.switchTo('other.typ')
  await bob.goOnline()
  // An edit here is what makes the server save, and the page say so.
  await bob.typeAtEndOf(1, ' changed')
  await bob.seesSaved()
  // The server has it by now, and writes it to git soon.
  await server.kill()
  await server.start()
  await expect.poll(() => bob.savedText('main.typ')).toBe('Alpha offline\nBravo\nCharlie')
})

test('offline edits by someone alone survive an outside push', async ({ startSession, server }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  server.push(bob.session.repo, { 'main.typ': 'Alpha\nBravo\nCharlie pushed' })
  await expect.poll(() => bob.savedText('main.typ')).toContain('pushed')
  await bob.goOnline()
  await expectText([bob], 'main.typ', 'Alpha offline\nBravo\nCharlie pushed')
})

test('an outside push to both ends of a file leaves offline edits and the cursor in the middle in place', async ({
  startSession,
  server,
}) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await alice.goToEndOf(2)
  await bob.goOffline()
  await bob.typeAtEndOf(2, ' offline')
  server.push(bob.session.repo, { 'main.typ': 'Alpha pushed\nBravo\nCharlie pushed' })
  await expect.poll(() => alice.text()).toBe('Alpha pushed\nBravo\nCharlie pushed')
  await alice.type(' here')
  await expectText([alice], 'main.typ', 'Alpha pushed\nBravo here\nCharlie pushed')
  await bob.goOnline()
  // Both typed at the same spot; either may come first.
  await expect.poll(() => bob.text()).toMatch(/^Alpha pushed\nBravo( here offline| offline here)\nCharlie pushed$/)
  await expectText([alice, bob], 'main.typ', await bob.text())
})

test('an outside push to the open file leaves the cursor in place', async ({ startSession, server }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  await bob.goToEndOf(2)
  server.push(bob.session.repo, { 'main.typ': 'Alpha pushed\nBravo\nCharlie' })
  await expect.poll(() => bob.text()).toBe('Alpha pushed\nBravo\nCharlie')
  await bob.type(' here')
  await expectText([bob], 'main.typ', 'Alpha pushed\nBravo here\nCharlie')
})

test('replacing the open file leaves the cursor in place', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goToEndOf(2)
  await alice.replace('main.typ', 'Alpha replaced\nBravo\nCharlie')
  await expect.poll(() => bob.text()).toBe('Alpha replaced\nBravo\nCharlie')
  await bob.type(' here')
  await expectText([alice, bob], 'main.typ', 'Alpha replaced\nBravo here\nCharlie')
})

test('a commit takes a file along that was renamed just before', async ({ startSession, server }) => {
  const [alice, bob] = await startSession({ 'main.typ': 'Main' }, 'Alice', 'Bob')
  const { page, session } = alice
  await alice.replace('draft.typ', 'Draft')
  await alice.open('main.typ')
  await page.route('**/commit', async (route) => {
    await bob.rename('draft.typ', 'notes.typ')
    await route.continue()
  }, { times: 1 })
  const panel = await alice.openChanges()
  await panel.getByLabel('What changed').fill('Add a draft')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(panel).toBeHidden()
  expect(server.read(session.repo, 'notes.typ')).toBe('Draft')
})
