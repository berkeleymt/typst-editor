/** Who someone is: what they may do, and what they are called. */
import { expect, expectText, test } from './support/fixtures.ts'

const FILES = {
  'main.typ': 'Alpha\nBravo\nCharlie',
  'other.typ': 'Other',
}

for (const how of ['removed', 'demoted', 'signed out'] as const) {
  test(`someone ${how} while editing can't change anything after`, async ({ startSession, server }) => {
    const people = await startSession(FILES, 'Alice', 'Bob')
    const [alice, bob] = people
    const { repo, workspace } = alice.session
    const connection = bob.page.waitForEvent('websocket')
    await Promise.all(people.map((p) => p.open('main.typ')))
    await bob.typeAtEndOf(1, ' before')
    await expectText(people, 'main.typ', 'Alpha before\nBravo\nCharlie')

    // The server looks every 5 seconds.
    const ended = (await connection).waitForEvent('close', { timeout: 20_000 })
    if (how === 'removed') server.setOthersRole(workspace, null)
    if (how === 'demoted') server.setOthersRole(workspace, 'view')
    if (how === 'signed out') await bob.signOutElsewhere()
    await ended

    // Whether the page still lets him type is up to the page; it must not reach anyone.
    if (how === 'removed') await expect(bob.page.getByText('You no longer have access')).toBeVisible()
    if (how === 'demoted') await expect(bob.page.getByText('Read only', { exact: true })).toBeVisible()
    if (how !== 'removed') await bob.typeAtEndOf(2, ' after')
    await alice.typeAtEndOf(3, ' from Alice')
    await expectText([alice], 'main.typ', 'Alpha before\nBravo\nCharlie from Alice')
    await alice.commit('Edit')
    expect(server.read(repo, 'main.typ')).toBe('Alpha before\nBravo\nCharlie from Alice')
    // His editor may be gone by now.
    if (how !== 'demoted') await expect(bob.page.locator('body')).not.toContainText('from Alice')
    await expectText([alice], 'main.typ', 'Alpha before\nBravo\nCharlie from Alice')
  })
}

test('edits that were not sent are kept when someone may only view from now on', async ({ startSession, server }) => {
  const [, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  server.setOthersRole(bob.session.workspace, 'view')
  await bob.goOnline()
  await expect(bob.page.getByText('You can only view this workspace now', { exact: true })).toBeVisible()
  await expect(bob.page.getByText('Copy them before you close this tab')).toBeVisible()
  await expect.poll(() => bob.leftovers()).toEqual([{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }])
})

test('edits left in two tabs are not sent when their owner may edit again', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const tab = await bob.openTab()
  await Promise.all([bob.open('main.typ'), tab.open('main.typ')])
  await bob.goOffline()
  await tab.seesOffline()
  await bob.typeAtEndOf(1, ' one')
  await tab.typeAtEndOf(2, ' two')
  server.setOthersRole(bob.session.workspace, 'view')
  await bob.goOnline()
  await expect(bob.page.getByText('You can only view this workspace now', { exact: true })).toBeVisible()
  await expect(tab.page.getByText('You can only view this workspace now', { exact: true })).toBeVisible()
  await expect.poll(() => bob.leftovers()).toEqual([{ path: 'main.typ', text: 'Alpha one\nBravo\nCharlie' }])
  await expect.poll(() => tab.leftovers()).toEqual([{ path: 'main.typ', text: 'Alpha\nBravo two\nCharlie' }])

  server.setOthersRole(bob.session.workspace, 'edit')
  await bob.open('main.typ')
  await bob.typeAtEndOf(3, ' three')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha\nBravo\nCharlie three')
})

test('someone signed out elsewhere is told, and their edits are sent once they sign in', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.signOutElsewhere()
  const signIn = bob.page.getByRole('link', { name: 'Sign in' })
  await signIn.waitFor()
  await expect(bob.page.getByText('You were signed out')).toBeVisible()
  await bob.typeAtEndOf(1, ' unsent')
  // In a new window, so that this one keeps the text.
  const opened = bob.page.waitForEvent('popup')
  await signIn.click()
  await opened
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha unsent\nBravo\nCharlie')
  await expect.poll(() => bob.text()).toBe('Alpha unsent\nBravo\nCharlie')
})

test('losing access twice leaves the unsent text of both times', async ({ startSession, server }) => {
  const [, bob] = await startSession(FILES, 'Alice', 'Bob')
  const lowered = bob.page.getByText('You can only view this workspace now', { exact: true })
  await bob.open('main.typ')
  const loseAccess = async (text: string) => {
    await bob.goOffline()
    await bob.typeAtEndOf(1, text)
    server.setOthersRole(bob.session.workspace, 'view')
    await bob.goOnline()
    await expect(lowered.first()).toBeVisible()
  }
  await loseAccess(' first')
  await expect.poll(() => bob.leftoversHere('main.typ')).toHaveLength(1)
  server.setOthersRole(bob.session.workspace, 'edit')
  const edit = bob.page.getByRole('button', { name: 'Edit', exact: true })
  // As coming back to the window does, which asks for the workspace again.
  await expect(async () => {
    await bob.page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await expect(edit).toBeVisible({ timeout: 1000 })
  }).toPass()
  // Not tried again: a click that worked takes the button away.
  await edit.click()
  await expect(bob.page.getByText('Read only', { exact: true })).toBeHidden()
  await expect.poll(() => bob.text()).toBe(FILES['main.typ'])
  await loseAccess(' second')
  await expect
    .poll(() => bob.leftoversHere('main.typ'))
    .toEqual([
      { path: 'main.typ', text: 'Alpha first\nBravo\nCharlie' },
      { path: 'main.typ', text: 'Alpha second\nBravo\nCharlie' },
    ])
})

test("unsent edits are not sent as someone else's who signs in", async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await Promise.all([alice.open('main.typ'), bob.open('main.typ')])
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  await bob.signOutElsewhere()
  const signedIn = await page.context().request.get('/auth/login', { headers: { 'X-Remote-User': 'Carol' } })
  expect(signedIn.ok()).toBe(true)
  await bob.goOnline()
  await expect.poll(() => bob.leftoversHere('main.typ')).toEqual([{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }])
  await expect(page.getByText('Someone else signed in.')).toBeVisible()
  await alice.typeAtEndOf(3, ' later')
  await expectText([alice], 'main.typ', 'Alpha\nBravo\nCharlie later')
})

test('a name with < in it stops nobody from saving or committing', async ({ startSession, server }) => {
  const [ada, bob] = await startSession(FILES, 'Ada <3', 'Bob')
  const { repo } = ada.session
  await Promise.all([ada.open('main.typ'), bob.open('other.typ')])
  await ada.typeAtEndOf(1, ' from Ada')
  await bob.typeAtEndOf(1, ' from Bob')
  await expectText([ada], 'main.typ', 'Alpha from Ada\nBravo\nCharlie')
  await expectText([bob], 'other.typ', 'Other from Bob')
  await bob.commit('Edit together')
  await ada.typeAtEndOf(2, ' too')
  await expectText([ada], 'main.typ', 'Alpha from Ada\nBravo too\nCharlie')
  await ada.commit('Edit alone')
  expect(server.read(repo, 'main.typ')).toBe('Alpha from Ada\nBravo too\nCharlie')
  expect(server.read(repo, 'other.typ')).toBe('Other from Bob')
})
