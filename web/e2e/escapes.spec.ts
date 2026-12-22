import { expect, test } from './support/fixtures.ts'

test('an escaped dollar, bracket or quote gets no closing one', async ({ startSession }) => {
  const [alice] = await startSession({ 'main.typ': '\n' }, 'Alice')
  await alice.open('main.typ')

  for (const [typed, text] of [
    ['#table([\\$5,000', '#table([\\$5,000])'],
    ['\\[draft', '\\[draft'],
    ['#text("say \\"hi', '#text("say \\"hi")'],
    // The first backslash escapes the second one, not the dollar.
    ['\\\\$x', '\\\\$x$'],
    ['$x', '$x$'],
  ]) {
    await alice.replaceText('')
    await alice.type(typed)
    await expect.poll(() => alice.text()).toBe(text)
  }

  // Taking one back leaves the bracket that closes the block.
  await alice.replaceText('')
  await alice.type('#[draft \\[')
  await alice.page.keyboard.press('Backspace')
  await alice.type('$')
  await expect.poll(() => alice.text()).toBe('#[draft \\$]')
})
