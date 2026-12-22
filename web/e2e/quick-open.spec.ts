import { expect, test } from './support/fixtures.ts'

test('quick open finds a file by words in any order, and Enter opens it', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '= Demo', 'bmt-2025/lanyards/main.typ': '= Lanyards' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.keyboard.press('Control+p')
  const results = page.getByRole('dialog').getByText('main.typ')
  await expect(results).toHaveCount(2)
  await page.keyboard.type('lanyards 2025')
  await expect(results).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect.poll(() => new URL(page.url()).searchParams.get('file')).toBe('bmt-2025/lanyards/main.typ')
})

test('quick open puts the file whose exact name was typed first', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '= Demo', 'meetingnotes.typ': 'One', 'meeting notes.typ': 'Two' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.keyboard.press('Control+p')
  await page.keyboard.type('meeting notes.typ')
  await expect(page.getByRole('dialog').getByText('notes.typ')).toHaveCount(2)
  await page.keyboard.press('Enter')
  await expect.poll(() => new URL(page.url()).searchParams.get('file')).toBe('meeting notes.typ')
})

test('the search button finds text inside files, listed apart from file names', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '= Demo', 'parking.typ': 'Lots', 'guides/venue.typ': 'Intro\n\nFree parking after 5' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Search files and text' }).click()
  await page.keyboard.type('parking')
  await expect(page.getByRole('group', { name: 'Files', exact: true }).getByRole('menuitem')).toHaveText(['parking.typ'])
  const texts = page.getByRole('group', { name: 'Text in files' }).getByRole('menuitem')
  await expect(texts).toHaveText([/Free parking after 5/])
  await texts.click()
  await expect.poll(() => new URL(page.url()).searchParams.get('file')).toBe('guides/venue.typ')
  await expect(page.getByText('Ln 3,')).toBeVisible()
})
