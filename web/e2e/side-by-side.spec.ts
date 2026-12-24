import { expect, expectText, test } from './support/fixtures.ts'

const lines = (...changed: [number, string][]) => {
  const all = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  for (const [number, text] of changed) all[number - 1] = text
  return all.join('\n')
}

test('a conflict can be seen side by side, and settled there one part at a time', async ({ startSession, server }, info) => {
  const people = await startSession({ 'main.typ': lines() }, 'Alice', 'Bob')
  const [alice, bob] = people
  const { page } = alice
  await alice.replace('main.typ', lines([2, 'line 2 from here'], [18, 'line 18 from here']))
  await Promise.all(people.map((p) => p.open('main.typ')))
  server.push(alice.session.repo, { 'main.typ': lines([2, 'line 2 pushed'], [18, 'line 18 pushed\nand one more']) })
  await page.getByRole('button', { name: 'Rebase onto main' }).first().click()

  await page.getByRole('button', { name: 'Side by side' }).click()
  const ours = page.getByRole('group', { name: 'Conflict, this session' })
  const others = page.getByRole('group', { name: 'Conflict, other version' })
  await expect(ours).toHaveCount(2)
  await expect(alice.content).toBeHidden()
  // The lines that clash are beside each other, and what is the same is folded.
  const [left, right] = await Promise.all(['line 2 from here', 'line 2 pushed'].map((text) => page.getByText(text, { exact: true }).filter({ visible: true }).boundingBox()))
  expect(left!.y).toBe(right!.y)
  expect(left!.x).toBeLessThan(right!.x)
  await expect(page.getByRole('button', { name: /unchanged lines/ })).toBeVisible()
  await page.screenshot({ path: info.outputPath('side-by-side.png') })

  await others.first().getByRole('button', { name: 'Use this' }).click()
  await expect(ours).toHaveCount(1)
  const second = '<<<<<<< This session\nline 18 from here\n=======\nline 18 pushed\nand one more\n>>>>>>> main'
  await expectText([bob], 'main.typ', lines([2, 'line 2 pushed'], [18, second]))

  // The text is as it was left, and undo there brings the conflict back.
  await page.getByRole('button', { name: 'Back to text' }).click()
  await expect(alice.content).toBeVisible()
  await alice.content.click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(ours).toHaveCount(2)

  await page.getByRole('button', { name: 'Side by side' }).click()
  await ours.first().getByRole('button', { name: 'Use this' }).click()
  await expect(ours).toHaveCount(1)
  await ours.getByRole('button', { name: 'Keep both' }).click()
  await expect(page.getByText(/has a conflict/)).toHaveCount(0)
  await expect(alice.content).toBeVisible()
  await expectText(people, 'main.typ', lines([2, 'line 2 from here'], [18, 'line 18 from here\nline 18 pushed\nand one more']))
})

test('uncommitted changes open a conflict side by side, and broken markers are said to be', async ({ startSession, server }) => {
  const [alice] = await startSession({ 'main.typ': lines(), 'other.typ': 'Other' }, 'Alice')
  const { page } = alice
  await alice.replace('main.typ', lines([2, 'from here']))
  await alice.open('other.typ')
  server.push(alice.session.repo, { 'main.typ': lines([2, 'pushed']) })
  await page.getByRole('button', { name: 'Rebase onto main' }).first().click()
  await page.getByRole('button', { name: 'Side by side' }).click()
  await expect(page.getByRole('group', { name: 'Conflict, this session' })).toHaveCount(1)
  await alice.replace('main.typ', lines([2, '<<<<<<< This session\nfrom here\npushed\n>>>>>>> main']))
  await expect(page.getByText('The conflict markers are broken')).toBeVisible()

  // Also where another one is whole, or only the line between the versions is left.
  const whole = '<<<<<<< This session\nmine\n=======\ntheirs\n>>>>>>> main'
  await alice.replace('main.typ', lines([5, '>>>> A quote'], [18, whole]))
  await expect(page.getByRole('group', { name: 'Conflict, this session' })).toHaveCount(1)
  await alice.replace('main.typ', lines([2, '<<<<<<< This session\nfrom here\npushed\n>>>>>>> main'], [18, whole]))
  await expect(page.getByText('The conflict markers are broken')).toBeVisible()
  await alice.replace('main.typ', lines([5, '>>>> A quote'], [18, whole]))
  await expect(page.getByRole('group', { name: 'Conflict, this session' })).toHaveCount(1)
  await alice.replace('main.typ', lines([2, '<<<<<<<\nfrom here'], [18, whole]))
  await expect(page.getByText('The conflict markers are broken')).toBeVisible()
  await alice.replace('main.typ', lines([2, 'from here\n=======\npushed']))
  await expect(page.getByText('The conflict markers are broken')).toBeVisible()

  // Going to a line shows the text.
  await page.keyboard.press('Control+g')
  await expect(alice.content).toBeVisible()
  await expect(page.locator('.cm-goto-line').getByRole('textbox')).toBeFocused()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Mark as resolved' }).click()
  await expect(alice.content).toBeVisible()
})
