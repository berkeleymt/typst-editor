/** Several people in one session: whatever happens, everyone ends up with the same text. */
import { expect, expectText, LOADING, type Person, test } from './support/fixtures.ts'

// `test.fail` marks a known bug: once it is fixed the test fails until it is made a plain `test`.

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
}

/** Drops everything this page sends from its next edit on. Resolves once that edit is dropped. */
async function loseEdits({ page }: Person) {
  await page.evaluate(() => {
    const { send } = WebSocket.prototype
    WebSocket.prototype.send = function (data) {
      // 2 is an update: the edits. Nothing after them gets through either.
      if (data instanceof Uint8Array && data[0] === 2) document.documentElement.dataset.lostEdit = ''
      if (document.documentElement.dataset.lostEdit === undefined) send.call(this, data)
    }
  })
  // Not a promise in the page: Chrome can garbage-collect one while Playwright waits for it.
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.lostEdit)).toBe('')
}

/** Makes writes of the saved copies fail, as when Chrome leaves a page before they are done. */
async function loseSavedCopies({ page }: Person) {
  await page.evaluate(() => {
    const { add } = IDBObjectStore.prototype
    IDBObjectStore.prototype.add = function (...args) {
      const request = add.apply(this, args)
      this.transaction.abort()
      return request
    }
  })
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
  await alice.page.getByRole('link', { name: 'Back to now' }).click()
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
  const cursors = bob.page.locator('.cm-ySelectionCaret')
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
  const seenBy = (person: typeof alice) => person.page.locator('.cm-ySelectionCaret')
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

test('offline edits are sent after a reload even when the saved copy is slow to read', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  await bob.editsReachDisk()
  await bob.page.goto('about:blank')
  await bob.goOnline()
  await bob.page.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB)
    indexedDB.open = (...args) => {
      const request = open(...args)
      Object.defineProperty(request, 'onsuccess', {
        set(handler) {
          request.addEventListener('success', (event) => setTimeout(() => handler(event), 1500))
        },
      })
      return request
    }
  })
  await bob.open('other.typ')
  await expectText([alice], 'main.typ', 'Alpha offline\nBravo\nCharlie')
})

test('offline edits are sent again when the connection drops while they are being sent', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  const lost = loseEdits(bob)
  await bob.goOnline()
  await lost
  await bob.open('other.typ')
  await expectText([alice], 'main.typ', 'Alpha offline\nBravo\nCharlie')
})

test('text typed right before the page loads another file is not lost', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  // What Chrome does to both when it leaves a page soon after typing, but only now and then.
  const lost = loseEdits(bob)
  await loseSavedCopies(bob)
  await bob.typeAtEndOf(1, ' new')
  await lost
  await bob.open('other.typ')
  await expectText([alice], 'main.typ', 'Alpha new\nBravo\nCharlie')
})

test('text typed right before leaving a page is not lost when another tab is sending older edits', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  // Only this tab is offline.
  await bob.page.evaluate(() => {
    window.WebSocket = class extends WebSocket {
      constructor() {
        super('ws://localhost:1')
      }
    }
    window.dispatchEvent(new Event('offline'))
  })
  await loseSavedCopies(bob)
  await bob.typeAtEndOf(1, ' new')

  const tab = await bob.openTab()
  const held: (() => void)[] = []
  await tab.page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer().onMessage((message) => {
      if (message === 'received') held.push(() => ws.send(message))
      else ws.send(message)
    })
  })
  await tab.open('main.typ')
  // It has sent what it found of the first tab's edits.
  await expect.poll(() => held.length).toBe(1)
  await bob.page.goto('about:blank')
  held[0]()
  await expect.poll(() => tab.page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('typst-editor:sending:')))).toBe(false)
  await bob.open('other.typ')
  await expectText([alice], 'main.typ', 'Alpha new\nBravo\nCharlie')
})

for (const change of ['renamed', 'deleted'] as const) {
  test(`text on its way when a colleague ${change} the file is not lost`, async ({ startSession }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    bob.network.goSilent()
    await bob.typeAtEndOf(1, ' late')
    if (change === 'renamed') await alice.rename('main.typ', 'moved.typ')
    else await alice.remove('main.typ')
    bob.network.recover()
    const text = 'Alpha late\nBravo\nCharlie'
    if (change === 'renamed') await expect.poll(() => alice.savedText('moved.typ')).toBe(text)
    // Kept on Bob's device to show him, as for text typed offline.
    else await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text }])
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
  await expect(bob.page).toHaveURL(/moved\.typ/)
  await bob.typeAtEndOf(1, ' still here')
  await expect.poll(() => alice.savedText('moved.typ')).toBe('Alpha still here\nBravo\nCharlie')
})

test('a renamed file stays open when the file list is the first to say so', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  const held: (() => void)[] = []
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((message) => {
      // 5 says where a file went.
      if (typeof message !== 'string' && message[0] === 5) held.push(() => ws.send(message))
      else ws.send(message)
    })
  })
  await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
  await bob.insertAtEndOf(1, ' mine')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha mine\nBravo\nCharlie')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await alice.rename('main.typ', 'moved.typ')
  await expect(page.getByText("main.typ isn't in this workspace.")).toBeVisible()
  expect(held).toHaveLength(1)
  held[0]()
  await expect(page).toHaveURL(/moved\.typ/)
  await expect(page.getByRole('tab', { name: 'main.typ' })).toBeHidden()
  await expect(page.locator('.cm-content')).toBeVisible()
  await bob.undo()
  await expectText([bob], 'moved.typ', FILES['main.typ'])

  // The pinned preview follows too.
  await bob.switchTo('other.typ')
  await alice.switchTo('moved.typ')
  await alice.typeAtEndOf(1, ' pinned')
  await expect(bob.preview).toContainText('pinned', LOADING)
})

for (const place of ['a commit is open', 'only the preview is shown']) {
  test(`a file renamed while ${place} is there under its new name afterwards`, async ({ startSession }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    const { page } = bob
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    if (place === 'a commit is open') {
      await page.getByRole('button', { name: 'File history' }).click()
      await page.getByRole('row', { name: 'Change main.typ, other.typ' }).click()
    } else {
      await page.getByRole('button', { name: 'Show only the preview' }).click()
    }
    await expect(page.locator('.cm-content')).toBeHidden()
    await alice.rename('main.typ', 'moved.typ')
    if (place === 'a commit is open') await page.getByRole('tab', { name: /moved\.typ/ }).click()
    await expect(page).toHaveURL(/moved\.typ/)
  })
}

test('offline edits are all sent after a swap that only one of two tabs saw', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'third.typ': 'Third' }, 'Alice', 'Bob')
  await Promise.all([alice.open('third.typ'), bob.open('main.typ')])
  const tab = await bob.openTab()
  await tab.open('other.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' one')
  await bob.editsReachDisk()
  await bob.page.goto('about:blank')
  await alice.rename('main.typ', 'swap.typ')
  await alice.rename('other.typ', 'main.typ')
  await alice.rename('swap.typ', 'other.typ')
  await bob.goOnline()
  // The page follows the file it has open to its new name.
  await expect(tab.page).toHaveURL(/main\.typ/)
  await expect.poll(() => tab.text()).toBe('Other')
  await tab.goOffline()
  // Now both documents were last known as main.typ.
  await tab.typeAtEndOf(1, ' two')
  await tab.page.waitForTimeout(500)
  await tab.page.close()
  await bob.goOnline()
  await bob.open('third.typ')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Other two')
  await expect.poll(() => alice.savedText('other.typ')).toBe('Alpha one\nBravo\nCharlie')
})

test('text that did not arrive before leaving the session is sent on coming back', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  const lost = loseEdits(bob)
  await bob.typeAtEndOf(1, ' late')
  await lost
  await bob.editsReachDisk()
  await bob.page.evaluate(() => window.history.pushState({}, '', '/'))
  await expect(bob.content).toHaveCount(0)
  await bob.open('other.typ')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha late\nBravo\nCharlie')
})

test('offline edits made in two tabs are both sent after closing them', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'third.typ': 'Third' }, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  const tab = await bob.openTab()
  await tab.open('other.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' one')
  await tab.typeAtEndOf(1, ' two')
  await tab.editsReachDisk()
  await tab.page.close()
  await bob.page.goto('about:blank')
  await bob.goOnline()
  await bob.open('third.typ')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha one\nBravo\nCharlie')
  await expect.poll(() => alice.savedText('other.typ')).toBe('Other two')
})

for (const change of ['sent', 'kept if the file was deleted'] as const) {
  test(`offline edits made in a tab that was closed are ${change}, though another shows the file`, async ({
    startSession,
  }) => {
    const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
    await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
    const tab = await bob.openTab()
    await tab.open('main.typ')
    await bob.goOffline()
    await tab.typeAtEndOf(1, ' closed')
    await bob.typeAtEndOf(2, ' open')
    await tab.editsReachDisk()
    await tab.page.close()
    const text = 'Alpha closed\nBravo open\nCharlie'
    if (change === 'sent') {
      await bob.goOnline()
      await expect.poll(() => alice.savedText('main.typ')).toBe(text)
    } else {
      await alice.remove('main.typ')
      await bob.goOnline()
      await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text }])
    }
  })
}

test('offline text from a deleted file is not lost when the browser has no room to keep it', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('other.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' offline')
  await bob.page.evaluate(() => {
    for (let size = 4_000_000; size >= 1; size = Math.floor(size / 2)) {
      try {
        for (let i = 0; ; i++) localStorage.setItem(`filler-${size}-${i}`, 'x'.repeat(size))
      } catch {
        // Full for this size; fill the rest with smaller ones.
      }
    }
  })
  await alice.remove('main.typ')
  const refused = bob.page.waitForEvent('pageerror')
  await bob.goOnline()
  await refused
  await bob.page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith('filler')) localStorage.removeItem(key)
  })
  await bob.open('other.typ')
  await expect
    .poll(() => bob.keptTexts())
    .toEqual([{ path: 'main.typ', text: 'Alpha offline\nBravo\nCharlie' }])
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

test('text from a file deleted twice is kept both times', async ({ startSession }) => {
  const [alice, bob] = await startSession({ ...FILES, 'main.typ': 'First' }, 'Alice', 'Bob')
  await bob.open('main.typ')
  const deleteWhileTyping = async () => {
    bob.network.goSilent()
    await bob.typeAtEndOf(1, ' late')
    await alice.remove('main.typ')
    bob.network.recover()
  }
  await deleteWhileTyping()
  await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text: 'First late' }])
  await alice.replace('main.typ', 'Second')
  await bob.open('main.typ')
  await deleteWhileTyping()
  await expect
    .poll(() => bob.keptTexts())
    .toEqual([
      { path: 'main.typ', text: 'First late' },
      { path: 'main.typ', text: 'Second late' },
    ])
})

test('"Saved" waits for offline edits in files that are no longer open', async ({ startSession }) => {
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
  expect(await bob.savedText('main.typ')).toBe('Alpha offline\nBravo\nCharlie')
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

test('a commit refused because its file was just renamed says so, and goes through when tried again', async ({ startSession, server }) => {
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
  const commit = panel.getByRole('button', { name: 'Commit 1 file to main' })
  await commit.click()
  await expect(panel.getByRole('alert')).toHaveText("Couldn't commit: these files changed while you were committing. Check the list and commit again.")
  await expect(panel.getByRole('row', { name: 'notes.typ' })).toBeVisible()
  await expect(panel.getByLabel('What changed')).toHaveValue('Add a draft')
  await commit.click()
  await expect(panel).toBeHidden()
  expect(server.read(session.repo, 'notes.typ')).toBe('Draft')
})
