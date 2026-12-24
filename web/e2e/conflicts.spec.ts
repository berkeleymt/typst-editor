/** Settling a file that changed both here and on main. */
import type { Page } from '@playwright/test'

import { expect, expectText, test } from './support/fixtures.ts'

const lines = (...changed: [number, string][]) => {
  const all = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  for (const [number, text] of changed) all[number - 1] = text
  return all.join('\n')
}

const conflict = (mine: string, theirs: string) => `<<<<<<< This session\n${mine}\n=======\n${theirs}\n>>>>>>> main`
const rebase = (page: Page) => page.getByRole('button', { name: 'Rebase onto main' }).first()
const ours = (page: Page) => page.getByRole('group', { name: 'Conflict, this session' })
const others = (page: Page) => page.getByRole('group', { name: 'Conflict, other version' })

test('rebasing puts both versions in the text, and each conflict is settled by itself', async ({ startSession, server }, info) => {
  const people = await startSession({ 'main.typ': lines() }, 'Alice', 'Bob')
  const [alice, bob] = people
  const { page } = alice
  const { repo } = alice.session
  await Promise.all(people.map((p) => p.open('main.typ')))
  await alice.typeAtEndOf(2, ' from here')
  await alice.typeAtEndOf(18, ' from here')
  await expectText(people, 'main.typ', lines([2, 'line 2 from here'], [18, 'line 18 from here']))
  server.push(repo, { 'main.typ': lines([2, 'line 2 pushed'], [10, 'line 10 only pushed'], [18, 'line 18 pushed']) })

  // Until then only what doesn't clash comes in.
  await expect(page.getByText('main.typ has conflicting changes on main.')).toBeVisible()
  await expectText(people, 'main.typ', lines([2, 'line 2 from here'], [10, 'line 10 only pushed'], [18, 'line 18 from here']))
  await page.screenshot({ path: info.outputPath('banner.png') })
  await rebase(page).click()
  const first = conflict('line 2 from here', 'line 2 pushed')
  const second = conflict('line 18 from here', 'line 18 pushed')
  await expectText(people, 'main.typ', lines([2, first], [10, 'line 10 only pushed'], [18, second]))
  await expect(rebase(page)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('rebased.png') })

  await others(page).first().getByRole('button', { name: 'Use this' }).click()
  await expect(others(page)).toHaveCount(1)
  // The same lines change on main again: its side is updated, and what was settled stays.
  server.push(repo, { 'main.typ': lines([2, 'line 2 pushed'], [10, 'line 10 only pushed'], [18, 'line 18 pushed again']) })
  await rebase(page).click()
  const again = conflict('line 18 from here', 'line 18 pushed again')
  await expectText(people, 'main.typ', lines([2, 'line 2 pushed'], [10, 'line 10 only pushed'], [18, again]))

  await ours(bob.page).getByRole('button', { name: 'Keep both' }).click()
  const settled = lines([2, 'line 2 pushed'], [10, 'line 10 only pushed'], [18, 'line 18 from here\nline 18 pushed again'])
  await expectText(people, 'main.typ', settled)
  await expect(page.getByText(/has a conflict/)).toHaveCount(0)
  await alice.commit('Settle')
  expect(server.read(repo, 'main.typ')).toBe(settled)
})

test('with a broken marker, rebasing leaves the text alone and says what to do', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': lines() }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('main.typ', lines([2, 'mine']))
  await alice.open('main.typ')
  server.push(repo, { 'main.typ': lines([2, 'pushed']) })
  await rebase(page).click()
  await expectText([alice], 'main.typ', lines([2, conflict('mine', 'pushed')]))
  const broken = lines([2, conflict('mine', 'pushed').replace('=======\n', '')])
  await alice.replace('main.typ', broken)
  server.push(repo, { 'main.typ': lines([2, 'pushed again']) })
  await rebase(page).click()
  await expect(page.getByText(/Fix the conflict markers first, or press “Mark as resolved”/)).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe(broken)
})

test('a file deleted here and changed on main is settled by picking a side', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.fileRow('other.typ').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect.poll(() => alice.savedText('other.typ')).toBeNull()
  server.push(alice.session.repo, { 'other.typ': 'Other pushed' })

  await rebase(page).click()
  await expect(page.getByRole('button', { name: 'Keep it deleted' })).toBeVisible()
  await page.getByRole('button', { name: "Use main's" }).click()
  await expect.poll(() => alice.savedText('other.typ')).toBe('Other pushed')
  await expect(page.getByText(/has a conflict/)).toHaveCount(0)
})

test('rebasing is the main button until something can be committed', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' here')
  await expectText([alice], 'main.typ', 'Main here')
  server.push(repo, { 'main.typ': 'Main pushed' })
  await expect(rebase(page)).toHaveCount(1)
  await alice.replace('other.typ', 'Other here')
  const panel = await alice.openChanges()
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeDisabled()
  await expect(panel.getByRole('button', { name: 'Rebase onto main' })).toBeVisible()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect.poll(() => server.read(repo, 'other.typ')).toBe('Other here')
  expect(server.read(repo, 'main.typ')).toBe('Main pushed')
})

test('a conflict in a renamed file is settled once, under its new name', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'draft.typ': lines() }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.rename('draft.typ', 'final.typ')
  await alice.open('final.typ')
  await alice.typeAtEndOf(2, ' from here')
  await expectText([alice], 'final.typ', lines([2, 'line 2 from here']))
  server.push(repo, { 'draft.typ': lines([2, 'line 2 pushed']) })

  await rebase(page).click()
  await ours(page).getByRole('button', { name: 'Keep both' }).click()
  const settled = lines([2, 'line 2 from here\nline 2 pushed'])
  await expectText([alice], 'final.typ', settled)
  await alice.commit('Settle')
  expect(server.list(repo)).toEqual(['final.typ'])
  expect(server.read(repo, 'final.typ')).toBe(settled)
})

test('a folder here can replace a file pushed under its name', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('forms/waiver.typ', 'Waiver')
  await alice.open('main.typ')
  server.push(repo, { forms: 'A file' })

  await rebase(page).click()
  await page.getByRole('button', { name: 'Keep the folder' }).click()
  await expect(page.getByText(/has a conflict/)).toHaveCount(0)
  await alice.commit('Keep the folder')
  expect(server.list(repo)).toEqual(['forms/waiver.typ', 'main.typ'])
})

test('a file here never replaces a folder pushed under its name, and renaming it keeps both', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.replace('notes', 'Mine')
  await alice.open('main.typ')
  server.push(repo, { 'notes/outside.typ': 'Outside' })

  await expect(page.getByText('main has a folder named notes. Rename the file here to keep both.')).toBeVisible()
  await expect(page.getByRole('button', { name: "Use main's folder" })).toBeVisible()
  await alice.rename('notes', 'notes.typ')
  await expect(page.getByText(/has a folder named/)).toHaveCount(0)
  await alice.commit('Keep both')
  expect(server.list(repo)).toEqual(['main.typ', 'notes.typ', 'notes/outside.typ'])
  expect(server.read(repo, 'notes.typ')).toBe('Mine')
})

test('a commit that meets a conflicting push changes nothing, and names the file', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  const { repo } = alice.session
  await alice.open('main.typ')
  await alice.typeAtEndOf(1, ' here')
  await expectText([alice], 'main.typ', 'Main here')
  await page.route('**/commit', async (route) => {
    server.push(repo, { 'main.typ': 'Main pushed' })
    await route.continue()
  })

  const panel = await alice.openChanges()
  await panel.getByRole('button', { name: 'Commit 1 file to main' }).click()
  await expect(panel.getByRole('alert').last()).toHaveText(/^Nothing was committed\. .*: main\.typ\.$/)
  await expect(panel.getByRole('checkbox', { name: 'main.typ', exact: true })).toBeDisabled()
  expect(server.read(repo, 'main.typ')).toBe('Main pushed')
  await expect(panel.getByRole('button', { name: 'Rebase onto main' })).toBeVisible()
  expect(await alice.savedText('main.typ')).toBe('Main here')
})
