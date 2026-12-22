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

test('pages fit the width until someone zooms, with a gap between them', async ({ startSession }) => {
  const source = '#set page(paper: "a4")\n#text(fill: gradient.linear(red, blue))[First page]\n#pagebreak()\nSecond page\n#pagebreak()\n#set page(width: 300pt, height: 200pt)\nSmall page\n'
  const [alice] = await startSession({ 'main.typ': source }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const sheets = alice.preview.locator('.sheet')
  await expect(sheets).toHaveCount(3, { timeout: 90_000 })
  const box = async (index: number) => (await sheets.nth(index).boundingBox())!
  const width = async () => (await box(0)).width
  // The room for pages, between the panel's paddings.
  const room = () => alice.preview.evaluate((pages) => pages.parentElement!.clientWidth - 32)

  expect(await width()).toBeCloseTo(await room(), 0)
  const [first, second, small] = [await box(0), await box(1), await box(2)]
  expect(second.y - (first.y + first.height)).toBeCloseTo(16, 0)
  expect(small.width / first.width).toBeCloseTo(300 / 596, 2)
  expect(small.x + small.width / 2).toBeCloseTo(first.x + first.width / 2, 0)

  const resize = page.getByRole('separator', { name: 'Resize preview' })
  const narrow = await width()
  const handle = (await resize.boundingBox())!
  await page.mouse.move(handle.x, handle.y + 200)
  await page.mouse.down()
  await page.mouse.move(handle.x - 150, handle.y + 200, { steps: 5 })
  await page.mouse.up()
  await expect.poll(width).toBeCloseTo(narrow + 150, 0)
  expect(await width()).toBeCloseTo(await room(), 0)

  // The middle of the view stays put.
  const scroller = alice.preview.locator('..')
  const middle = async () => {
    const [view, sheet] = [(await scroller.boundingBox())!, await box(1)]
    return (view.y + view.height / 2 - sheet.y) / sheet.height
  }
  await sheets.nth(1).evaluate((sheet) => sheet.scrollIntoView({ block: 'center' }))
  const before = await middle()
  const fitted = await width()
  await page.getByRole('button', { name: 'Zoom in' }).click()
  await expect.poll(width).toBeCloseTo(fitted * 1.2, 0)
  expect(Math.abs((await middle()) - before)).toBeLessThan(0.02)
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(width).toBeCloseTo(fitted / 1.2, 0)

  // Resizing leaves a chosen zoom alone, and so does typing.
  await resize.focus()
  await page.keyboard.press('ArrowLeft')
  await alice.typeAtEndOf(4, ' changed')
  await expect(alice.preview).toContainText('Second page changed')
  expect(await width()).toBeCloseTo(fitted / 1.2, 0)

  await page.getByRole('button', { name: 'Hide preview' }).click()
  await expect(alice.preview).toBeHidden()
  await page.getByRole('button', { name: 'Show preview' }).click()
  await expect.poll(width).toBeCloseTo(fitted / 1.2, 0)

  // Near the end, where the shorter document can't be scrolled as far.
  await scroller.evaluate((view) => view.scrollTo(0, view.scrollHeight))
  await page.getByRole('button', { name: 'Zoom in' }).click()
  await page.getByRole('button', { name: 'Zoom in' }).click()
  await expect.poll(width).toBeCloseTo(fitted * 1.2, 0)
  await sheets.nth(1).evaluate((sheet) => sheet.scrollIntoView({ block: 'end' }))
  const nearEnd = await middle()
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(width).toBeCloseTo(fitted, 0)
  expect(Math.abs((await middle()) - nearEnd)).toBeLessThan(0.02)

  await page.getByRole('button', { name: 'Fit to width' }).click()
  await expect.poll(async () => (await width()) - (await room())).toBeCloseTo(0, 0)
  await expect(page.getByRole('button', { name: 'Fit to width' })).toHaveCount(0)
})

test("the preview's name and pages change together, and pages that take long leave no old ones behind", async ({ startSession }) => {
  const [alice] = await startSession({ 'badgers.typ': 'Sixteen badgers.\n', 'otters.typ': 'Twelve otters.\n', 'foxes.typ': 'Nine foxes.\n' }, 'Alice')
  const { page } = alice
  await alice.open('badgers.typ')
  await expect(alice.preview).toContainText('badgers', { timeout: 90_000 })
  const row = (name: string) => page.getByRole('treegrid', { name: 'Files' }).getByRole('row', { name })

  // What the pane says and shows in every frame, whenever that changes.
  const seen = await alice.preview.evaluateHandle((pages) => {
    const list: string[] = []
    const look = () => {
      const words = pages.shadowRoot!.querySelector('.pages')!.textContent!.match(/badgers|otters|foxes/)?.[0] ?? 'nothing'
      const name = pages.parentElement!.previousElementSibling!.textContent!.match(/\w+(?=\.typ)/)![0]
      if (list.at(-1) !== `${name}: ${words}`) list.push(`${name}: ${words}`)
      requestAnimationFrame(look)
    }
    look()
    return list
  })
  await row('otters.typ').click()
  await expect(alice.preview).toContainText('otters')
  await row('badgers.typ').click()
  await expect(alice.preview).toContainText('badgers')

  // Its text can't be read for now.
  alice.network.goSilent()
  await row('foxes.typ').click()
  await expect.poll(async () => (await seen.jsonValue()).at(-1)).toBe('foxes: nothing')
  alice.network.recover()
  await expect(alice.preview).toContainText('foxes')
  for (const moment of await seen.jsonValue()) expect(['badgers: badgers', 'otters: otters', 'foxes: foxes', 'badgers: nothing', 'otters: nothing', 'foxes: nothing']).toContain(moment)
})

test('text under the mouse is highlighted, and the document is prepared for a click', async ({ startSession }) => {
  const main = '= Handbook <top>\n\nSixteen badgers.\n\nTwelve otters.\n\n#link("https://example.com")[Elsewhere]\n'
  const [alice] = await startSession({ 'main.typ': main }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  const preview = page.locator('.typst-pages')
  await expect(preview).toContainText('Elsewhere', { timeout: 90_000 })
  const badgers = preview.getByText('Sixteen badgers.')
  const otters = preview.getByText('Twelve otters.')
  const link = preview.locator('.pseudo-link')
  const gray = 'rgba(0, 0, 0, 0.08)'
  const none = 'rgba(0, 0, 0, 0)'
  await expect(badgers).toHaveCSS('background-color', none)

  const prepared = page.waitForRequest((request) => request.url().endsWith('/jump/prepare'))
  await badgers.hover()
  await expect(badgers).toHaveCSS('background-color', gray)
  await expect(badgers).toHaveCSS('cursor', 'pointer')
  expect((await prepared).postDataJSON()).toEqual({ main: 'main.typ' })

  await otters.hover()
  await expect(otters).toHaveCSS('background-color', gray)
  await expect(badgers).toHaveCSS('background-color', none)

  await link.hover()
  await expect(link).toHaveCSS('fill', gray)
  await page.locator('.cm-content').hover()
  await expect(link).not.toHaveCSS('fill', gray)
  await expect(otters).toHaveCSS('background-color', none)
})

test('the preview gives way in a narrow window, instead of pushing the rest out', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': 'Sixteen badgers.' }, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await expect(page.locator('.typst-pages')).toContainText('badgers', { timeout: 90_000 })

  await page.setViewportSize({ width: 540, height: 850 })
  await expect(page.getByRole('button', { name: 'Show only the preview' })).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => [...document.querySelectorAll('#root > *')].map((el) => el.scrollWidth - el.clientWidth))).toEqual([0])
})
