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
