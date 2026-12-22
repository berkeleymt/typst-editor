/** What shows when the pointer rests on a name in the editor. */
import { expect, test } from './support/fixtures.ts'

const LIB = `#let plain(body, subtitle: none, title: "") = body

/// Lays out a handout. #link("javascript:window.ran = 1")[Trap]
///
/// - body (content): The text of the page.
/// - title (str): Shown at the top.
/// -> content
#let explained(body, title: "", size: 11pt) = body
`

test("a function's signature shows, and only the parameters that are explained", async ({ startSession }) => {
  const main = '#import "lib.typ": explained, plain\n\n\n#plain[a]\n\n#explained[b]\n'
  const [alice] = await startSession({ 'main.typ': main, 'lib.typ': LIB }, 'Alice')
  await alice.open('main.typ')
  const docs = alice.page.locator('.cm-docs')
  const line = (number: number) => alice.page.locator('.cm-line').nth(number - 1)

  // Until the language server has read the files, it has nothing to show.
  await expect(async () => {
    await line(2).hover()
    await line(4).getByText('plain').hover()
    await expect(docs).toHaveText('plain(  body,  subtitle: none = none,  title: str = "",)', { timeout: 5_000 })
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
})
