/** What shows when the pointer rests on a name in the editor. */
import { expect, test } from './support/fixtures.ts'

const LIB = `#let plain(body, subtitle: none, title: "", total: 1 + 2) = body

/// Lays out a handout. #link("javascript:window.ran = 1")[Trap]
///
/// - body (content): The text of the page.
/// - title (str): Shown at the top.
/// -> content
#let explained(body, title: "", size: 11pt) = body
`

test("a function's signature shows, and only the parameters that are explained", async ({ startSession }) => {
  const main = '#import "lib.typ": explained, plain\n\n\n#plain[a]\n\n#explained[b]\n\n#"abc".len()\n\n#pagebreak()\n'
  const [alice] = await startSession({ 'main.typ': main, 'lib.typ': LIB }, 'Alice')
  await alice.open('main.typ')
  const docs = alice.page.locator('.cm-docs')
  const line = (number: number) => alice.page.locator('.cm-line').nth(number - 1)

  // Until the language server has read the files, it has nothing to show.
  await expect(async () => {
    await line(2).hover()
    await line(4).getByText('plain').hover()
    await expect(docs).toHaveText('plain(  body,  subtitle: none = none,  title: str = "",  total = 1 + 2,)', { timeout: 5_000 })
  }).toPass({ timeout: 90_000 })
  const color = (text: string) => docs.getByText(text, { exact: true }).first().evaluate((node) => getComputedStyle(node).color)
  expect(await color('plain')).toBe(await line(4).getByText('plain').evaluate((node) => getComputedStyle(node).color))
  expect(await color('none')).not.toBe(await color('plain'))

  await line(6).getByText('explained').hover()
  await expect(docs).toContainText('Lays out a handout.')
  await expect(docs.locator('dt')).toHaveText(['body', 'title'])
  await expect(docs.locator('dd')).toHaveText(['The text of the page.', 'Shown at the top.'])
  await expect(docs.getByText('Trap')).toBeVisible()
  await expect(docs.locator('[href^="javascript:"]')).toHaveCount(0)

  const leave = async () => {
    await alice.page.mouse.move(0, 0)
    await expect(docs).toHaveCount(0)
  }
  // The link to the docs belongs to the function, not to its last parameter.
  await leave()
  await line(8).getByText('len').hover()
  await expect(docs).toContainText('The length of the string')
  await expect(docs.locator('.cm-docs-links')).toHaveText('Open docs')
  await expect(docs.locator('dt')).toHaveCount(0)
  await leave()
  await line(10).getByText('pagebreak').hover()
  await expect(docs.locator('dt')).toHaveText(['to', 'weak'])
  await expect(docs.locator('dd').last()).not.toContainText('Open docs')
  await expect(docs.locator('.cm-docs-links')).toHaveText('Open docs')
})
