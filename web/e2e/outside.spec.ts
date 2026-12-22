// Changes made to the repository outside the editor, while people have it open.
import { expect, expectText, test } from './support/fixtures.ts'

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
}

test('replacing a branch with one inside it does not stop syncing or commits', async ({ startSession, server }) => {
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

test('a fix made here and outside stays reverted once it is reverted outside', async ({ startSession, server }) => {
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

test('a commit dropped from main by a force-push leaves the editor too', async ({ startSession, server }) => {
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

test('a refused push says why, and the same commit goes in once it is let through', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' typed')
  await expectText([alice], 'main.typ', 'Alpha typed\nBravo\nCharlie')

  server.refusePushes(repo, 'main is protected')
  await page.getByRole('button', { name: 'Commit 1' }).click()
  const panel = page.getByRole('region', { name: 'Changes', exact: true })
  await panel.getByLabel('What changed').fill('Type more')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(panel.getByRole('alert')).toContainText('main is protected')
  await expect(panel.getByLabel('What changed')).toHaveValue('Type more')
  expect(server.read(repo, 'main.typ')).toBe(FILES['main.typ'])
  expect(await alice.savedText('main.typ')).toBe('Alpha typed\nBravo\nCharlie')

  server.acceptPushes(repo)
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(page.getByText('Committed to main')).toBeVisible()
  expect(server.read(repo, 'main.typ')).toBe('Alpha typed\nBravo\nCharlie')
  expect(server.newestMessage(repo)).toMatch(/^Type more\n/)
})
