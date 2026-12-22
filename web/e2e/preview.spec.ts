import { expect, test } from './support/fixtures.ts'

test("the preview's own styles stay inside it, and its pages can still be clicked", async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '= Handbook\n\n#include "part.typ"\n', 'part.typ': 'Sixteen badgers.\n' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const preview = page.locator('.typst-pages')
  await expect(preview).toContainText('badgers', { timeout: 90_000 })

  // Typst's pages style every `svg` with `fill: none`, which would blank the app's icons.
  const fill = await page.evaluate(() => {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    document.body.append(icon)
    const value = getComputedStyle(icon).fill
    icon.remove()
    return value
  })
  expect(fill).not.toBe('none')

  // Dragging across the text selects it and stays on this file.
  const text = preview.getByText('Sixteen badgers.')
  const box = (await text.boundingBox())!
  const jumps: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/jump/source')) jumps.push(request.url())
  })
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()
  expect(jumps).toEqual([])

  // So does extending a selection with Shift held.
  await text.click({ modifiers: ['Shift'] })
  expect(jumps).toEqual([])

  // A click inside a selection keeps it, so clear it first.
  await page.locator('.cm-content').click()
  await text.click()
  await expect.poll(() => alice.text()).toContain('Sixteen badgers.')
  expect(jumps).toHaveLength(1)
})
