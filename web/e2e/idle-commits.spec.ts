import { expect, test, tick } from './support/fixtures.ts'

const IDLE_SECONDS = 8
const FILES = { 'a.typ': 'One\nTwo\nThree\n', 'b.typ': 'B\n' }

test.beforeAll(async ({ server }) => {
  await server.kill()
  // What earlier tests left would all be committed now.
  server.forgetSessions()
  await server.start(undefined, IDLE_SECONDS)
})
test.afterAll(async ({ server }) => {
  await server.kill()
  await server.start()
})

const past = () => new Promise((resolve) => setTimeout(resolve, (IDLE_SECONDS + 5) * 1000))

test('a file left out of the next commit stays out until it is ticked again', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { repo } = alice.session
  await alice.open('b.typ')
  await alice.typeAtEndOf(1, '!')
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  const panel = await alice.openChanges()
  await tick(panel, 'b.typ')
  await expect.poll(() => server.read(repo, 'a.typ')).toBe('One!\nTwo\nThree\n')
  await past()
  expect(server.read(repo, 'b.typ')).toBe('B\n')
  await tick(panel, 'b.typ')
  await expect.poll(() => server.read(repo, 'b.typ')).toBe('B!\n')
})

test('nothing is committed while someone describes it, and their description is used', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { repo } = alice.session
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  const panel = await alice.openChanges()
  await panel.getByLabel('What changed').fill('My own careful message')
  await past()
  expect(server.read(repo, 'a.typ')).toBe('One\nTwo\nThree\n')
  await expect(panel.getByLabel('What changed')).toHaveValue('My own careful message')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect.poll(() => server.newestMessage(repo)).toContain('My own careful message')
})

test('an open history lists a commit as it is made', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('b.typ')
  await bob.page.getByRole('button', { name: 'main, history' }).click()
  const commits = bob.page.getByRole('grid', { name: 'Commits' })
  await expect(commits.getByRole('row', { name: /Change a\.typ/ })).toBeVisible()
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  await expect(commits.getByRole('row', { name: 'Edit a.typ' })).toBeVisible()
})

test('a file waits while a change in it is open', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { repo } = alice.session
  await alice.open('a.typ')
  await alice.typeAtEndOf(2, '!')
  await alice.clickMark(1)
  const opened = { before: ['Two'], after: ['Two!'] }
  await expect.poll(() => alice.openedChange()).toEqual(opened)
  await past()
  expect(await alice.openedChange()).toEqual(opened)
  expect(server.read(repo, 'a.typ')).toBe('One\nTwo\nThree\n')
  await alice.page.keyboard.press('Escape')
  await expect.poll(() => server.read(repo, 'a.typ')).toBe('One\nTwo!\nThree\n')
})

test('a reload keeps what was left out and the description being written', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { repo } = alice.session
  await alice.open('b.typ')
  await alice.typeAtEndOf(1, '!')
  let panel = await alice.openChanges()
  await tick(panel, 'b.typ')
  // The panel is open again after it.
  await alice.page.reload()
  await expect(panel.getByRole('checkbox', { name: 'b.typ', exact: true })).not.toBeChecked()
  await past()
  expect(server.read(repo, 'b.typ')).toBe('B\n')

  await panel.getByLabel('What changed').fill('My own careful message')
  await tick(panel, 'b.typ')
  await alice.page.reload()
  await expect(panel.getByLabel('What changed')).toHaveValue('My own careful message')
  await past()
  expect(server.read(repo, 'b.typ')).toBe('B\n')
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect.poll(() => server.newestMessage(repo)).toContain('My own careful message')
  await alice.page.reload()
  await alice.open('b.typ')
  await alice.typeAtEndOf(1, '?')
  panel = await alice.openChanges()
  await expect(panel.getByLabel('What changed')).toHaveValue('')
})

test('a description goes with the changes it was for', async ({ startSession, server }) => {
  const [alice] = await startSession(FILES, 'Alice')
  const { repo } = alice.session
  await alice.open('a.typ')
  await alice.typeAtEndOf(1, '!')
  const panel = await alice.openChanges()
  await panel.getByLabel('What changed').fill('My own careful message')
  await alice.page.keyboard.press('Escape')
  await alice.goToEndOf(1)
  await alice.page.keyboard.press('Backspace')
  await expect(alice.page.getByRole('button', { name: 'main, history' })).toBeVisible()
  await alice.open('b.typ')
  await alice.typeAtEndOf(1, '!')
  await expect.poll(() => server.read(repo, 'b.typ'), { timeout: 40_000 }).toBe('B!\n')
  expect(server.newestMessage(repo)).not.toContain('My own careful message')
})
