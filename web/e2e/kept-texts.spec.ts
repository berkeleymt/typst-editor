/** Text that couldn't be sent: where the person finds it, and what others replaced. */
import { readFile } from 'node:fs/promises'

import { expect, test } from './support/fixtures.ts'

const FILES = { 'main.typ': 'Alpha\nBravo\nCharlie', 'other.typ': 'Other' }

test('text for a deleted file can be read, copied, downloaded and deleted', async ({ startSession }) => {
  const [alice, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await bob.open('main.typ')
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  await alice.remove('main.typ')
  await bob.goOnline()

  await expect(page.getByText("Your last edits to main.typ couldn't be sent.")).toBeVisible()
  await page.getByRole('button', { name: 'Show', exact: true }).click()
  const kept = page.getByRole('listitem', { name: 'main.typ' })
  await expect(kept).toContainText('Alpha unsent')
  await expect(kept).toContainText('The file was deleted')

  const text = 'Alpha unsent\nBravo\nCharlie'
  await kept.getByRole('button', { name: 'Copy' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text)
  const downloading = page.waitForEvent('download')
  await kept.getByRole('button', { name: 'Download' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('main.typ')
  expect(await readFile(await download.path(), 'utf8')).toBe(text)

  await kept.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('button', { name: 'Delete edits' }).click()
  await expect(page.getByText("couldn't be sent")).toHaveCount(0)
  expect(await bob.keptTexts()).toEqual([])
})

for (const role of ['view', null] as const) {
  test(`unsent text is shown to someone who ${role ? 'may only view' : 'lost access'}, also after a reload`, async ({ startSession, server }) => {
    const [, bob] = await startSession(FILES, 'Alice', 'Bob')
    const { page } = bob
    await bob.open('main.typ')
    await bob.goOffline()
    await bob.typeAtEndOf(1, ' unsent')
    server.setOthersRole(bob.session.workspace, role)
    await bob.goOnline()
    const show = page.getByRole('button', { name: role ? 'Show' : 'Show your unsent edits', exact: true })
    await expect(show).toBeVisible()
    await page.reload()
    if (!role) await expect(page.getByText('You no longer have access')).toBeVisible()
    await show.click()
    await expect(page.getByRole('listitem', { name: 'main.typ' })).toContainText('Alpha unsent')
  })
}

test('text typed offline is shown to someone who lost access while the editor was closed', async ({ startSession, server }) => {
  const [, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await bob.open('main.typ')
  const address = page.url()
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  // Long enough for the edit to be on Bob's disk.
  await page.waitForTimeout(500)
  await page.goto('about:blank')
  server.setOthersRole(bob.session.workspace, null)
  await bob.goOnline()
  // An address in another capitalization is the same workspace.
  await page.goto(address.replace(bob.session.workspace, bob.session.workspace.toUpperCase()))
  await page.getByRole('button', { name: 'Show your unsent edits' }).click()
  await expect(page.getByRole('listitem', { name: 'main.typ' })).toContainText('Alpha unsent')

  // So is an old link.
  await page.goto(`/w/${bob.session.workspace}?file=main.typ`)
  await page.getByRole('button', { name: 'Show your unsent edits' }).click()
  await expect(page.getByRole('listitem', { name: 'main.typ' })).toContainText('Alpha unsent')

  // It is still sent if Bob gets access again.
  server.setOthersRole(bob.session.workspace, 'edit')
  await page.goto(address)
  await expect.poll(() => bob.savedText('main.typ')).toBe('Alpha unsent\nBravo\nCharlie')
  await expect(page.getByText("couldn't be sent")).toHaveCount(0)
})

test('text typed in an older version of the app is shown, and can be deleted', async ({ startSession, server }) => {
  const [, bob] = await startSession(FILES, 'Alice', 'Bob')
  const { page } = bob
  await bob.open('main.typ')
  const address = page.url()
  await bob.goOffline()
  await bob.typeAtEndOf(1, ' unsent')
  await page.waitForTimeout(500)
  // Marks didn't say which document they were about.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith('typst-editor:unsent:')) continue
      const marks = JSON.parse(localStorage.getItem(key)!) as { docId?: string }[]
      localStorage.setItem(key, JSON.stringify(marks.map(({ docId: _, ...mark }) => mark)))
    }
  })
  await page.goto('about:blank')
  server.setOthersRole(bob.session.workspace, null)
  await bob.goOnline()
  await page.goto(address)
  await page.getByRole('button', { name: 'Show your unsent edits' }).click()
  const kept = page.getByRole('listitem', { name: 'main.typ' })
  await expect(kept).toContainText('Alpha unsent')
  await kept.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('button', { name: 'Delete edits' }).click()
  await expect(kept).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('You no longer have access')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Show your unsent edits' })).toHaveCount(0)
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
  await bob.page.getByRole('button', { name: 'Show it' }).click()
  await expect(bob.page).toHaveURL(/\/history\?.*entry=/)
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
