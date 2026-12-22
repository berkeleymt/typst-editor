/** Several people in one session: whatever happens, everyone ends up with the same text. */
import { expect, expectText, test } from './support/fixtures.ts'

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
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

test('undo takes back only your own typing', async ({ startSession }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(1, ' one')
  await bob.typeAtEndOf(3, ' two')
  await expectText(people, 'main.typ', 'Alpha one\nBravo\nCharlie two')
  await alice.undo()
  await expectText(people, 'main.typ', 'Alpha\nBravo\nCharlie two')
})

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

test('an outside push to the open file leaves the cursor in place', async ({ startSession, server }) => {
  const [bob] = await startSession(FILES, 'Bob')
  await bob.open('main.typ')
  await bob.goToEndOf(2)
  server.push(bob.session.repo, { 'main.typ': 'Alpha pushed\nBravo\nCharlie' })
  await expect.poll(() => bob.text()).toBe('Alpha pushed\nBravo\nCharlie')
  await bob.type(' here')
  await expectText([bob], 'main.typ', 'Alpha pushed\nBravo here\nCharlie')
})

test('restoring the open file leaves the cursor in place', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goToEndOf(2)
  await alice.restore('main.typ', 'Alpha restored\nBravo\nCharlie')
  await expect.poll(() => bob.text()).toBe('Alpha restored\nBravo\nCharlie')
  await bob.type(' here')
  await expectText([alice, bob], 'main.typ', 'Alpha restored\nBravo here\nCharlie')
})
