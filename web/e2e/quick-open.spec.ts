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
