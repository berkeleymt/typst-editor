/** Text that couldn't be sent: where the person finds it, and what others replaced. */
import * as Y from 'yjs'

import { expect, type Person, test } from './support/fixtures.ts'

const FILES = { 'main.typ': 'Alpha\nBravo\nCharlie', 'other.typ': 'Other' }

test('text for a deleted file can be read, copied and dismissed', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await bob.open('other.typ')
  await bob.switchTo('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  await bob.switchTo('other.typ')
  // Closing its tab doesn't lose it.
  const tab = page.getByRole('tab', { name: 'main.typ' })
  await tab.click({ button: 'middle' })
  await expect(tab).toHaveCount(0)
  await alice.remove('main.typ')
  await bob.goOnline()

  // It comes back without taking the place of the open file.
  await expect(tab).toBeVisible()
  await expect(bob.content).toHaveText('Other')
  await tab.click()
  await bob.switchTo('other.typ')
  await tab.click({ button: 'middle' })
  await tab.click()
  await expect(page.getByText("Your last edits to main.typ couldn't be sent. The file was deleted.")).toBeVisible()
  const text = 'Alpha unsent\nBravo\nCharlie'
  expect(await bob.leftoversHere()).toEqual([{ path: 'main.typ', text }])
  await page.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text)
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.getByText("couldn't be sent")).toHaveCount(0)
})

for (const role of ['view', null] as const) {
  test(`unsent text is shown to someone who ${role ? 'may only view' : 'lost access'}`, async ({ startSession, server }) => {
    const [, bob] = await startSession(FILES, 'Alice', 'Bob')
    const { page } = bob
    await bob.open('main.typ')
    await bob.goOffline()
    await bob.typeAtEndOf(1, ' unsent')
    server.setOthersRole(bob.session.workspace, role)
    await bob.goOnline()
    if (!role) await expect(page.getByText('You no longer have access', { exact: true })).toBeVisible()
    await expect.poll(() => bob.leftoversHere()).toEqual([{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }])
  })
}

/** Saves an edit in the browser as earlier versions of the app did, and returns the address to load next. */
async function saveOldEdit(person: Person, { isMarkOld = false } = {}) {
  const { page, session } = person
  // The server's answer to opening a file: its id and all of it.
  const id = (await person.idsOf('main.typ')).get('main.typ')!.replaceAll('-', '')
  const received = new Promise<Buffer>((resolve) =>
    page.on('websocket', (ws) =>
      ws.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string' && payload[0] === 1 && payload.subarray(1, 17).toString('hex') === id) resolve(payload)
      }),
    ),
  )
  await person.open('main.typ')
  const address = page.url()
  const text = (await received).subarray(17)
  const doc = new Y.Doc()
  Y.applyUpdate(doc, text)
  doc.getText('content').insert('Alpha'.length, ' unsent')
  const [sessionId] = await person.sessionIds()
  // The app would send them as it starts, so not on a page of it.
  await page.goto('/api/me')
  await page.evaluate(
    async ({ workspace, sessionId, docId, update, isMarkOld }) => {
      localStorage.setItem(`typst-editor:doc:${sessionId}:main.typ`, docId)
      const mark = { workspace, path: 'main.typ', tab: 'old', edit: 1 }
      localStorage.setItem(`typst-editor:unsent:${sessionId}`, JSON.stringify([isMarkOld ? mark : { ...mark, docId }]))
      await new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open(`typst-editor:${sessionId}:${docId}`)
        opening.onupgradeneeded = () => {
          opening.result.createObjectStore('updates', { autoIncrement: true })
          opening.result.createObjectStore('custom')
        }
        opening.onsuccess = () => {
          const writing = opening.result.transaction('updates', 'readwrite')
          writing.objectStore('updates').add(new Uint8Array(update))
          writing.oncomplete = () => {
            opening.result.close()
            resolve()
          }
          writing.onerror = () => reject(writing.error)
        }
      })
    },
    { workspace: session.workspace, sessionId, docId: id, update: [...Y.encodeStateAsUpdate(doc)], isMarkOld },
  )
  return address
}

/** What earlier versions of the app saved in this browser. */
const oldStorage = ({ page }: Person) =>
  page.evaluate(async () => [
    ...Object.keys(localStorage).filter((key) => /:(doc|unsent|kept|sending):/.test(key)),
    ...(await indexedDB.databases()).map(({ name }) => name),
  ])

for (const isMarkOld of [false, true]) {
  test(`edits saved by ${isMarkOld ? 'a much' : 'an'} older version of the app are sent`, async ({ startSession }) => {
    const [bob] = await startSession(FILES, 'Bob')
    await saveOldEdit(bob, { isMarkOld })
    // Any page sends them.
    await bob.page.goto('/')
    await expect.poll(() => bob.savedText('main.typ')).toBe('Alpha unsent\nBravo\nCharlie')
    await expect.poll(() => oldStorage(bob)).toEqual([])
  })
}

test('edits saved by an older version of the app are shown until dismissed if their file is gone', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const address = await saveOldEdit(bob)
  await alice.remove('main.typ')
  const left = [{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }]
  for (let i = 0; i < 2; i++) {
    await bob.page.goto(address)
    await expect.poll(() => bob.leftoversHere()).toEqual(left)
  }
  await bob.page.getByRole('button', { name: 'Dismiss' }).click()
  await expect.poll(() => oldStorage(bob)).toEqual([])
})

test('text set aside by an older version of the app is shown until dismissed', async ({ startSession }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  const kept = { workspace: bob.session.workspace, path: 'gone.typ', text: 'Old text', reason: 'deleted', at: 1 }
  const [sessionId] = await bob.sessionIds()
  await bob.page.evaluate(([key, value]) => localStorage.setItem(key, value), [`typst-editor:kept:${sessionId}`, JSON.stringify([kept])])
  await bob.page.reload()
  await bob.page.getByRole('tab', { name: 'gone.typ' }).click()
  expect(await bob.leftoversHere()).toEqual([{ path: 'gone.typ', text: 'Old text' }])
  await bob.page.getByRole('button', { name: 'Dismiss' }).click()
  await expect.poll(() => oldStorage(bob)).toEqual([])
})

test('others hear who discarded a file, and find what was there', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.typeAtEndOf(1, ' changed')
  await bob.seesSaved()
  await alice.discard('main.typ')
  const notice = 'Alice discarded the changes in main.typ'
  await expect(bob.page.getByText(notice)).toBeVisible()
  await expect(alice.page.getByText(notice)).toHaveCount(0)
  await bob.page.getByRole('link', { name: 'Show it' }).click()
  await expect(bob.page).toHaveURL(/[?&]commit=/)
  await expect(bob.page.getByText('Alpha changed').first()).toBeVisible()
})

test('others hear who restored a file', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  await alice.typeAtEndOf(1, ' changed')
  await alice.commit('Change it')
  const { request } = alice.page.context()
  const { commit } = await (await request.get(`${alice.session.api.replace(/\/sessions\/.*/, '')}/main`)).json()
  await alice.typeAtEndOf(1, ' again')
  await alice.seesSaved()
  const restored = await request.post(`${alice.session.api}/restore`, { data: { path: 'main.typ', commit } })
  expect(restored.ok(), await restored.text()).toBe(true)
  await expect(bob.page.getByText('Alice restored main.typ to an earlier version')).toBeVisible()
  await expect(bob.page.getByText('What was there before is in the history.')).toBeVisible()
})
