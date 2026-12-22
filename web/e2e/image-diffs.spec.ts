/** Images in the history. */
import type { Page } from '@playwright/test'

import { picture } from './support/documents.ts'
import { expect, type Person, test } from './support/fixtures.ts'

/** The smallest PNG, 1 by 1. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/** Opens the newest commit in the history. */
async function openNewest({ page, session }: Person) {
  const { entries } = await (await page.request.get(`/api${session.workspacePage}/log?limit=1`)).json()
  await page.goto(`${session.workspacePage}/history?entry=${entries[0].id}`)
}

const image = (page: Page, name: string) => page.getByRole('article').getByRole('img', { name, exact: true })

async function expectDrawn(page: Page, name: string, width: number) {
  await expect(image(page, name)).toBeVisible()
  await expect.poll(() => image(page, name).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(width)
}

test('a commit shows the images it added, and old and new of those it changed', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'logo.svg': picture('red'), 'old.svg': picture('green') }, 'Alice')
  const { page } = alice
  await alice.replace('logo.svg', picture('blue').replace('width="40"', 'width="60"'))
  await alice.replace('new.png', PIXEL)
  await alice.replace('broken.png', Buffer.from([0xff, 0xfe, 0x00]))
  await alice.remove('old.svg')
  await alice.commit('Change the pictures')

  await openNewest(alice)
  await expectDrawn(page, 'logo.svg, before', 40)
  await expectDrawn(page, 'logo.svg, after', 60)
  const [before, after] = await Promise.all(['before', 'after'].map((side) => image(page, `logo.svg, ${side}`).boundingBox()))
  expect(after!.y).toBe(before!.y)
  expect(after!.x).toBeGreaterThan(before!.x + before!.width)
  await expect(page.getByRole('article')).toContainText('60 × 40')
  await expectDrawn(page, 'new.png', 1)
  await expectDrawn(page, 'old.svg', 40)
  await expect(page.getByText("This image can't be shown.")).toBeVisible()

  // A changed file says so only when it has no line counts.
  await alice.open('main.typ')
  await alice.replace('new.png', Buffer.concat([PIXEL, Buffer.from([0])]))
  await alice.replace('main.typ', 'More')
  await alice.commit('Change the pixel')
  await openNewest(alice)
  const file = (name: string) => page.getByRole('article').getByRole('heading', { name })
  await expect(file('new.png')).toContainText('Changed')
  await expect(file('main.typ').getByRole('img', { name: '1 added, 1 removed' })).toBeVisible()
  await expect(file('main.typ')).not.toContainText('Changed')
})

test('a settled conflict about an image shows both versions and the result', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': 'Main', 'logo.svg': picture('red') }, 'Alice')
  const { page } = alice
  await alice.replace('logo.svg', picture('blue'))
  server.push(alice.session.repo, { 'logo.svg': picture('green').replace('width="40"', 'width="60"') })
  await alice.settle('logo.svg', 'theirs')
  await alice.replace('main.typ', 'More')
  await alice.commit('Settle the logo')

  await openNewest(alice)
  await expectDrawn(page, 'logo.svg, in the editor', 40)
  await expectDrawn(page, 'logo.svg, on main', 60)
  await expectDrawn(page, 'logo.svg', 60)
})

test("an image's scripts can't run as this site, and only names with an ending are images", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Main' }, 'Alice')
  const { page } = alice
  await alice.replace('logo.svg', picture('red'))
  await alice.replace('png', 'Plain words')
  await alice.replace('notes.constructor', 'Other words')
  await alice.commit('Add a picture and texts')

  await openNewest(alice)
  await expectDrawn(page, 'logo.svg', 40)
  // Opened in a tab of its own, a `blob:` address would belong to this site.
  await expect(image(page, 'logo.svg')).toHaveAttribute('src', /^data:/)
  await expect(page.getByRole('article')).toContainText('Plain words')
  await expect(page.getByRole('article')).toContainText('Other words')
})
