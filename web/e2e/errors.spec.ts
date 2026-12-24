/** Errors in a document: where they are marked, and what stays of the preview. */
import { expect, LOADING, test } from './support/fixtures.ts'

test('an error is underlined where it is, marked in the tree and listed, and the last pages stay', async ({ startSession }) => {
  const [person] = await startSession(
    { 'main.typ': 'Welcome, badgers.\n\n#include "handbook/check-in.typ"\n', 'handbook/check-in.typ': 'Doors open at nine.\n' },
    'Alice',
  )
  const { page } = person
  const pages = person.preview
  const underlined = page.locator('.cm-lintRange-error')
  const marked = (file: string) => page.getByRole('row', { name: file }).getByRole('img', { name: 'Has errors' })
  await person.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await expect(pages).toContainText('Doors open at nine.', LOADING)

  // Characters outside the basic plane count as one to Typst and two to the editor.
  await person.replace('handbook/check-in.typ', 'Doors open.\n\n🦡🦡 #late and #text(size: 11)[soon]\n')
  await expect(page.getByText('1 error', { exact: true })).toBeVisible()
  // The closed folder shows it too.
  await expect(marked('handbook')).toBeVisible()
  await page.getByRole('row', { name: 'handbook' }).click()
  await expect(marked('check-in.typ')).toBeVisible()
  await expect(marked('main.typ')).toHaveCount(0)
  await expect(underlined).toHaveCount(0)
  await expect(pages).toContainText('Doors open at nine.')
  await expect(pages).toHaveCSS('opacity', '0.5')
  const outdated = page.getByRole('button', { name: 'Out of date' })
  await outdated.click()
  const why = page.getByRole('dialog', { name: 'Why the preview is out of date' })
  await expect(why).toContainText('Fix 1 error to update the preview')
  await why.getByRole('link', { name: 'handbook/check-in.typ:3' }).click()
  await expect(why).toBeHidden()
  await expect(page.getByText('Ln 3, Col 7')).toBeVisible()

  await page.getByRole('button', { name: '1 error' }).click()
  await page.getByRole('dialog', { name: 'Problems' }).getByRole('link', { name: /unknown variable: late.*Line 3/ }).click()
  await expect(underlined).toHaveText('late')
  await expect(person.content).toBeFocused()
  await expect(page.getByText('Ln 3, Col 7')).toBeVisible()
  await underlined.hover()
  await expect(page.locator('.cm-tooltip-lint')).toHaveText('unknown variable: late')

  // With the preview hidden, errors still show.
  await page.getByRole('button', { name: 'Hide preview' }).click()
  await person.replaceText('Doors open at ten.\n')
  await expect(underlined).toHaveCount(0)
  await expect(page.getByRole('button', { name: '1 error' })).toHaveCount(0)
  await expect(marked('check-in.typ')).toHaveCount(0)
  await person.replaceText('#')
  await expect(underlined).toHaveText('#')
  await person.replaceText('Doors open at ten.\n')
  await page.getByRole('button', { name: 'Show preview' }).click()
  await expect(pages).toContainText('Doors open at ten.')
  await expect(pages).toHaveCSS('opacity', '1')
  await expect(outdated).toHaveCount(0)
})

test('an error inside a package is marked where the document uses it', async ({ startSession }) => {
  const [person] = await startSession(
    {
      'main.typ': '#import "@local/seal:0.1.0": stamp\n#stamp()\n',
      'packages/seal/0.1.0/typst.toml': '[package]\nname = "seal"\nversion = "0.1.0"\nentrypoint = "lib.typ"\n',
      'packages/seal/0.1.0/lib.typ': '#let stamp() = text(size: 11)[Seal]\n',
    },
    'Alice',
  )
  const { page } = person
  await person.open('main.typ')
  await expect(page.locator('.cm-lintRange-error')).toHaveText('stamp()', LOADING)
  await expect(page.getByText('Fix 1 error to see the preview')).toBeVisible()
  await page.getByRole('button', { name: '1 error' }).click()
  await expect(page.getByRole('dialog', { name: 'Problems' })).toContainText(/expected length, found integer.*lib\.typ:1.*from line 2/)
})

test('an error is underlined in the right place after an emoji and an unusual line break', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': 'One\u2028🦡 two\n🦡 #missing\n' }, 'Alice')
  await person.open('main.typ')
  await expect(person.page.locator('.cm-lintRange-error')).toHaveText('missing', LOADING)
})

test('a price or an email address that breaks the document says what to type instead', async ({ startSession }) => {
  const [person] = await startSession({ 'main.typ': 'The fee is $5,000 this year.\n' }, 'Alice')
  await person.open('main.typ')
  const problems = await person.openProblems({ timeout: 60_000 })
  const price = 'If this is a price or a plain $, type \\$ instead.'
  await expect(problems).toContainText(`unclosed delimiter. ${price}`)
  await person.replace('main.typ', 'It costs $5 for one and $10 for two.\n')
  await expect(problems).toContainText(`unknown variable: for. ${price}`)
  await person.replace('main.typ', 'It costs $.99 each and $1.99 for two.\n')
  await expect(problems).toContainText(`unknown variable: each. ${price}`)
  await person.replace('main.typ', 'Write to staff@berkeley.mt today.\n')
  await expect(problems).toContainText('in the document. If this is an email address or a plain @, type \\@ instead.')

  // Mistakes in math and in code stay as Typst has them.
  await person.replace('main.typ', 'Math with $wrong$ names.\n')
  await expect(problems).toContainText('unknown variable: wrong, hints:')
  await expect(problems).not.toContainText('instead')
  await person.replace('main.typ', 'Math with $"$5" + missing$ names.\n')
  await expect(problems).toContainText('unknown variable: missing, hints:')
  await expect(problems).not.toContainText('instead')
  await person.replace('main.typ', 'See #ref(<gone>).\n')
  await expect(problems).toContainText('label `<gone>` does not exist')
  await expect(problems).not.toContainText('instead')
})

test('without any pages, the preview lists the errors, and choosing one opens its line', async ({ startSession }) => {
  const [person] = await startSession(
    { 'main.typ': 'Welcome, badgers.\n\n#include "handbook/check-in.typ"\n', 'handbook/check-in.typ': 'Doors open.\n\n#(1 2)\n#(3 4)\n' },
    'Alice',
  )
  const { page } = person
  await person.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  const errors = page.getByRole('list', { name: 'Errors' })
  await expect(errors.getByRole('listitem')).toHaveCount(2, LOADING)
  await page.getByRole('button', { name: 'Show only the preview' }).click()
  await errors.getByRole('link', { name: 'handbook/check-in.typ:4' }).click()
  await expect(person.content).toBeFocused()
  await expect(page.getByText(/^Ln 4, /)).toBeVisible()

  // The open file's errors need only their line.
  await expect(errors.getByRole('listitem').last()).toHaveText(/Line 4from main\.typ:3$/)
  await person.replaceText('Doors open.\n')
  await expect(person.preview).toContainText('Doors open.')
  await expect(errors).toHaveCount(0)
})

test('errors are underlined in the changes and in search results, and stay at their words', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': '#include "gate.typ"\n', 'gate.typ': 'Gate\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await expect(alice.preview).toContainText('Gate', LOADING)
  await bob.open('gate.typ')
  await bob.replaceText(`Gate\n${'Row\n'.repeat(8)}Closes at #late today\n`)
  await bob.open('main.typ')
  await bob.replaceText('Hours\n#include "gate.typ"\n')

  await expect.poll(() => bob.savedText('main.typ')).toContain('Hours')
  await page.goto(`${new URL(page.url()).pathname}?file=main.typ&changes=main.typ`)
  await expect(page.locator('.cm-diff-header')).toHaveCount(2)
  const underlined = page.locator('.cm-lintRange-error')
  await expect(underlined).toHaveText('late', LOADING)
  await underlined.hover()
  await expect(page.locator('.cm-tooltip-lint')).toContainText('unknown variable: late')
  await page.mouse.move(0, 0)

  // Before it, in the same file.
  await page.locator('.cm-line').getByText('Gate', { exact: true }).click()
  await page.keyboard.press('Home')
  await page.keyboard.insertText('North ')
  await expect(underlined).toHaveText('late')
  await page.keyboard.press('F8')
  await page.keyboard.insertText('soon')
  await expect(page.locator('.cm-line').filter({ hasText: 'Closes at' })).toHaveText('Closes at #soon today')
  await expect(underlined).toHaveText('soon')

  // In search results only while its line is shown.
  const search = async (words: string) => {
    await page.keyboard.press('ControlOrMeta+Shift+f')
    await page.keyboard.type(words)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(page.getByRole('textbox', { name: 'Search results' })).toContainText(words)
  }
  await search('Closes')
  await expect(underlined).toHaveText('soon')
  await search('North')
  await expect(underlined).toHaveCount(0)
  await page.getByRole('button', { name: 'Show more lines' }).click()
  await expect(underlined).toHaveText('soon')
})

test('in the changes, F8 opens the fold an error is at the end of, and one up to the end of the file is underlined', async ({ startSession }) => {
  const [alice, bob] = await startSession({ 'main.typ': `Top\n${'Row\n'.repeat(30)}Closes at #missing\n`, 'other.typ': 'Other\n' }, 'Alice', 'Bob')
  const { page } = alice
  await alice.open('main.typ')
  await page.getByRole('button', { name: 'Keep previewing this file' }).click()
  await bob.open('main.typ')
  await bob.typeAtEndOf(1, '!')
  await expect.poll(() => bob.savedText('main.typ')).toContain('Top!')
  await page.goto(`${new URL(page.url()).pathname}?file=main.typ&changes=main.typ`)
  const underlined = page.locator('.cm-lintRange-error')
  const top = page.locator('.cm-line:not(.cm-diff-removed)').filter({ hasText: 'Top!' })
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1)
  await expect(page.getByText('unknown variable: missing').first()).toBeVisible(LOADING)
  await expect(underlined).toHaveCount(0)
  await top.click()
  await page.keyboard.press('F8')
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0)
  await expect(underlined).toHaveText('missing')
  await expect(underlined).toBeInViewport()

  await bob.replaceText('`example\n')
  await expect(underlined).toHaveText('`example', LOADING)
})
