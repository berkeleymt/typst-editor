// Changes made to the repository outside the editor, while people have it open.
//
// `test.fail` marks a known bug: once it is fixed the test fails until it is made a plain `test`.
import { expect, expectText, test } from './support/fixtures.ts'

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
}

test.fail('replacing a branch with one inside it does not stop syncing or commits', async ({ startSession, server }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  const { repo } = alice.session
  await Promise.all(people.map((p) => p.open('main.typ')))
  server.createBranch(repo, 'feature')
  server.push(repo, { 'main.typ': 'Alpha\nBravo\nCharlie pushed' })
  await expectText(people, 'main.typ', 'Alpha\nBravo\nCharlie pushed')

  server.deleteBranch(repo, 'feature')
  server.createBranch(repo, 'feature/x')
  server.push(repo, { 'main.typ': 'Alpha\nBravo\nCharlie pushed again' })
  await expectText(people, 'main.typ', 'Alpha\nBravo\nCharlie pushed again')
  await bob.typeAtEndOf(1, ' typed')
  await expectText(people, 'main.typ', 'Alpha typed\nBravo\nCharlie pushed again')
  await alice.commit('Typed')
  expect(server.read(repo, 'main.typ')).toBe('Alpha typed\nBravo\nCharlie pushed again')
})

test.fail('a fix made here and outside stays reverted once it is reverted outside', async ({ startSession, server }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  const { repo } = alice.session
  await Promise.all([alice.open('main.typ'), bob.open('other.typ')])
  await alice.typeAtEndOf(1, ' fixed')
  await expectText([alice], 'main.typ', 'Alpha fixed\nBravo\nCharlie')
  server.push(repo, { 'main.typ': 'Alpha fixed\nBravo\nCharlie pushed' })
  await alice.commitIfChanged('Fix')
  await expectText([alice], 'main.typ', 'Alpha fixed\nBravo\nCharlie pushed')

  server.push(repo, { 'main.typ': 'Alpha\nBravo\nCharlie pushed' })
  await expectText([alice], 'main.typ', 'Alpha\nBravo\nCharlie pushed')
  await bob.typeAtEndOf(1, ' changed')
  await expectText([bob], 'other.typ', 'Other changed')
  await bob.commit('Change other')
  expect(server.read(repo, 'main.typ')).toBe('Alpha\nBravo\nCharlie pushed')
})

test.fail('a commit dropped from main by a force-push leaves the editor too', async ({ startSession, server }) => {
  const people = await startSession(FILES, 'Alice', 'Bob')
  const [alice, bob] = people
  const { repo } = alice.session
  await alice.open('main.typ')
  await bob.open('other.typ')
  server.push(repo, { 'main.typ': 'Alpha\nBravo\nCharlie leaked' })
  await expectText([alice], 'main.typ', 'Alpha\nBravo\nCharlie leaked')
  await bob.typeAtEndOf(1, ' kept')
  await expectText([bob], 'other.typ', 'Other kept')

  server.dropNewestCommit(repo)
  await expectText([alice], 'main.typ', 'Alpha\nBravo\nCharlie')
  await alice.typeAtEndOf(1, ' typed')
  await expectText([alice], 'main.typ', 'Alpha typed\nBravo\nCharlie')
  await alice.commit('Typed')
  expect(server.read(repo, 'main.typ')).toBe('Alpha typed\nBravo\nCharlie')
  expect(server.read(repo, 'other.typ')).toBe('Other kept')
})
