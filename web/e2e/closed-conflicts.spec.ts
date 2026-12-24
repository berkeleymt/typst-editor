/** Settling conflicts in the uncommitted changes, between files that are closed there. */
import { canType, expect, test } from './support/fixtures.ts'

test('a conflict between closed files is settled without changing them, and is there again when its file is opened', async ({ startSession, server }, info) => {
  const [alice] = await startSession({ 'a.typ': 'a1\na2', 'b.typ': 'b1\nb2\nb3', 'c.typ': 'c1\nc2' }, 'Alice')
  const { page, session } = alice
  const closed = page.locator('.cm-diff-file')
  const row = (path: string) => page.locator('.cm-diff-row, .cm-diff-file').filter({ hasText: path }).first()
  const ours = page.getByRole('group', { name: 'Conflict, this session' })
  const others = page.getByRole('group', { name: 'Conflict, other version' })
  await alice.replace('a.typ', 'a1\na2 edited')
  // At both edges of the file, next to the closed ones.
  await alice.replace('b.typ', 'mine 1\nb2\nmine 3')
  await alice.replace('c.typ', 'c1 edited\nc2')
  await alice.open('a.typ')
  server.push(session.repo, { 'b.typ': 'theirs 1\nb2\ntheirs 3' })
  await page.getByRole('button', { name: 'Rebase onto main' }).first().click()
  const conflict = (n: number) => `<<<<<<< This session\nmine ${n}\n=======\ntheirs ${n}\n>>>>>>> main`
  const both = `${conflict(1)}\nb2\n${conflict(3)}\n`
  await expect.poll(() => alice.savedText('b.typ')).toBe(both)

  await page.goto(`${new URL(page.url()).pathname}?file=a.typ&changes=a.typ`)
  await expect.poll(() => canType(page)).toBe(true)
  await expect(ours).toHaveCount(2)
  for (const path of ['a.typ', 'c.typ']) await row(path).click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(2)
  await expect(ours).toHaveCount(2)
  await page.screenshot({ path: info.outputPath('closed.png') })

  await row('b.typ').click({ position: { x: 90, y: 8 } })
  await expect(closed).toHaveCount(3)
  await expect(ours).toHaveCount(0)
  await row('b.typ').click({ position: { x: 20, y: 8 } })
  await expect(ours).toHaveCount(2)

  const settled = async (text: string) => {
    await expect.poll(() => alice.savedText('b.typ')).toBe(text)
    await expect(closed).toHaveCount(2)
    expect(await alice.savedText('a.typ')).toBe('a1\na2 edited')
    expect(await alice.savedText('c.typ')).toBe('c1 edited\nc2')
  }
  for (const [side, button, first, last] of [
    [ours, 'Use this', 'mine 1', 'mine 3'],
    [ours, 'Keep both', 'mine 1\ntheirs 1', 'mine 3\ntheirs 3'],
    [others, 'Use this', 'theirs 1', 'theirs 3'],
  ] as const) {
    await side.last().getByRole('button', { name: button }).click()
    await settled(`${conflict(1)}\nb2\n${last}\n`)
    await side.first().getByRole('button', { name: button }).click()
    await settled(`${first}\nb2\n${last}\n`)
    await expect(ours).toHaveCount(0)
    if (side === others) break
    await page.keyboard.press('ControlOrMeta+z')
    await settled(`${conflict(1)}\nb2\n${last}\n`)
    await page.keyboard.press('ControlOrMeta+z')
    await settled(both)
    await expect(ours).toHaveCount(2)
  }
  await expect(page.getByText(/has a conflict/)).toHaveCount(0)
})
