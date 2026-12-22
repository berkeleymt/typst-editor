/** Who someone is: what they may do, and what they are called. */
import { expect, expectText, Person, test } from './support/fixtures.ts'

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
  await expect(bob.page.getByText('You can only view this workspace now')).toBeVisible()
  await expect(bob.page.getByText('They are kept in this browser')).toBeVisible()
  await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text: 'Alpha unsent\nBravo\nCharlie' }])
})

test('edits kept from two tabs are not sent when their owner may edit again', async ({ startSession, server }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const tab = new Person('Bob', { page: await bob.page.context().newPage(), network: bob.network }, bob.session)
  await Promise.all([bob.open('main.typ'), tab.open('main.typ')])
  await bob.goOffline()
  await tab.seesOffline()
  await bob.typeAtEndOf(1, ' one')
  await tab.typeAtEndOf(2, ' two')
  server.setOthersRole(bob.session.workspace, 'view')
  await bob.goOnline()
  await expect(bob.page.getByText('You can only view this workspace now')).toBeVisible()
  await expect(tab.page.getByText('You can only view this workspace now')).toBeVisible()
  await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text: 'Alpha one\nBravo two\nCharlie' }])

  server.setOthersRole(bob.session.workspace, 'edit')
  await bob.open('main.typ')
  await bob.typeAtEndOf(3, ' three')
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha\nBravo\nCharlie three')
})

test('a text too big to keep holds up neither the others nor the notice', async ({ startSession, server }) => {
  const big = 'x'.repeat(79).concat('\n').repeat(80_000)
  const [, bob] = await startSession({ ...FILES, 'big.typ': big }, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.switchTo('big.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' big')
  await bob.switchTo('main.typ')
  await bob.typeAtEndOf(1, ' small')
  server.setOthersRole(bob.session.workspace, 'view')
  await bob.goOnline()
  await expect(bob.page.getByText('They are kept in this browser')).toBeVisible()
  await expect.poll(() => bob.keptTexts()).toEqual([{ path: 'main.typ', text: 'Alpha small\nBravo\nCharlie' }])
})

test('someone signed out elsewhere is told, and their edits are sent once they sign in', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  await bob.open('main.typ')
  await bob.signOutElsewhere()
  const signIn = bob.page.getByRole('button', { name: 'Sign in' })
  await signIn.waitFor()
  await expect(bob.page.getByText('You were signed out')).toBeVisible()
  await bob.typeAtEndOf(1, ' unsent')
  await signIn.click()
  await expect.poll(() => alice.savedText('main.typ')).toBe('Alpha unsent\nBravo\nCharlie')
  await expect.poll(() => bob.text()).toBe('Alpha unsent\nBravo\nCharlie')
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
