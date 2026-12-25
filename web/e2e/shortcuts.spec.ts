import type { Page } from '@playwright/test'

import { expect, type Person, test } from './support/fixtures.ts'

const files = {
  'main.typ': '= Demo\n\nWelcome\n\nBye',
  'parking.typ': 'Lots',
  'guides/deep/venue.typ': 'Intro\n\nFree parking after 5',
}

/** The page and CodeMirror ask for this to tell which keys to use. */
const onMac = (page: Page) => page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))

const tab = ({ page }: Person, name: string) => page.getByRole('tab', { name })
const command = async ({ page }: Person, title: string) => {
  await page.keyboard.press('ControlOrMeta+Shift+p')
  await page.keyboard.type(title)
  return page.getByRole('menuitem', { name: title })
}

for (const vim of [false, true]) {
  test.describe(`on macOS, vim keys ${vim ? 'on' : 'off'}`, () => {
    test('⌘⇧F searches only the text of every file', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      await page.keyboard.press('Meta+Shift+f')
      await page.keyboard.type('parking')
      const rows = page.getByRole('dialog').getByRole('menuitem')
      await expect(rows).toHaveText([/Free parking after 5/])
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(alice.session.page('guides/deep/venue.typ'))
      await expect(page.getByText('Ln 3,')).toBeVisible()
      // The other two lists are there again after it.
      await page.keyboard.press('Meta+p')
      await page.keyboard.type('parking')
      await expect(page.getByRole('group', { name: 'Files', exact: true }).getByRole('menuitem')).toHaveText(['parking.typ'])
      await page.keyboard.press('Meta+Shift+p')
      await expect(page.getByRole('menuitem', { name: 'Go to line' })).toBeVisible()
    })

    test('⌃⇧G opens the uncommitted changes and closes them', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      const changes = page.getByRole('dialog', { name: 'Changes', exact: true })
      // Also with nothing to commit: just after an edit, the list does not have it yet.
      for (const key of ['Control+Shift+g', 'Meta+s']) {
        await page.keyboard.press(key)
        await expect(changes).toBeVisible()
        await page.keyboard.press('Control+Shift+g')
        await expect(changes).toBeHidden()
      }

      await alice.typeAtEndOf(1, ' day')
      await expect(page.getByRole('button', { name: '1 uncommitted change' })).toBeVisible()
      await page.keyboard.press('Control+Shift+g')
      await expect(changes).toBeVisible()
      await page.keyboard.press('Control+Shift+g')
      await expect(changes).toBeHidden()

      // With nothing to commit it can still be open, from the history.
      if (vim) await alice.undo()
      else await alice.deleteLastCharacters(1, ' day'.length)
      await expect(page.getByRole('button', { name: '1 uncommitted change' })).toBeHidden()
      await page.getByRole('button', { name: /, history$/ }).click()
      await page.getByRole('row', { name: 'No changes' }).click()
      await expect(changes).toBeVisible()
      await page.keyboard.press('Control+Shift+g')
      await expect(changes).toBeHidden()
    })

    test('⌘⌥B hides and shows the preview', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      // Option makes another character of the key.
      const press = () => page.evaluate(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: '∫', keyCode: 66, metaKey: true, altKey: true, bubbles: true, cancelable: true })))
      await expect(page.getByRole('button', { name: 'Hide preview' })).toBeEnabled()
      await press()
      await expect(page.getByRole('button', { name: 'Show preview' })).toBeVisible()
      await press()
      await expect(page.getByRole('button', { name: 'Hide preview' })).toBeVisible()
    })

    test('⌃1 to ⌃9 go to a tab', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      await alice.fileRow('parking.typ').dblclick()
      await expect(tab(alice, 'parking.typ')).toHaveAttribute('aria-selected', 'true')
      await page.keyboard.press('Control+1')
      await expect(tab(alice, 'main.typ')).toHaveAttribute('aria-selected', 'true')
      await expect(alice.content).toBeFocused()
      await page.keyboard.press('Control+9')
      await page.keyboard.press('Control+2')
      await expect(page).toHaveURL(alice.session.page('parking.typ'))
      await expect(alice.content).toHaveText('Lots')
    })

    test('⌘⇧E goes to the open file in the tree, also when that is hidden or the folder closed', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('guides/deep/venue.typ')
      await alice.fileRow('guides').click()
      await expect(alice.fileRow('venue.typ')).toHaveCount(0)
      await alice.content.click()
      await page.keyboard.press('Meta+b')
      await expect(page.getByRole('treegrid', { name: 'Files' })).toBeHidden()
      await page.keyboard.press('Meta+Shift+e')
      await expect(alice.fileRow('venue.typ')).toBeFocused()
      // Showing the tree again later leaves the cursor in the editor.
      await alice.content.click()
      await page.keyboard.press('Meta+b')
      await expect(page.getByRole('treegrid', { name: 'Files' })).toBeHidden()
      await page.keyboard.press('Meta+b')
      await expect(alice.fileRow('venue.typ')).toBeVisible()
      await expect(alice.content).toBeFocused()
    })

    test('⌃G goes to a line and ⌘L selects one', async ({ startSession }) => {
      const [alice] = await startSession(files, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      await page.keyboard.press('Control+g')
      await expect(page.getByRole('textbox', { name: 'Go to line' })).toBeFocused()
      await page.keyboard.type('3')
      await page.keyboard.press('Enter')
      await expect(page.getByText('Ln 3,')).toBeVisible()
      await page.keyboard.press('Meta+l')
      await expect.poll(() => page.evaluate(() => getSelection()?.toString().trim())).toBe('Welcome')

      // It works in the list of changes too.
      await alice.typeAtEndOf(1, ' day')
      await (await alice.openChanges()).getByRole('row', { name: /^main\.typ/ }).click()
      const buffer = page.getByRole('textbox', { name: 'Uncommitted changes' })
      await buffer.click()
      await page.keyboard.press('Control+g')
      await expect(page.getByRole('textbox', { name: 'Go to line' })).toBeFocused()
    })

    test('⌃- goes back to where the cursor was in other files, and ⌃⇧- forward', async ({ startSession }) => {
      const [alice] = await startSession({ 'one.typ': 'one\ntwo', 'two.typ': 'uno\ndos\ntres', 'dot.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>' }, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('one.typ')
      await alice.goToEndOf(2)
      await alice.fileRow('two.typ').click()
      await expect(alice.content).toContainText('uno')
      await alice.goToEndOf(3)
      const isAt = async (path: string, line: string) => {
        await expect(page).toHaveURL(alice.session.page(path))
        await expect(page.locator('.cm-activeLine')).toHaveText(line)
        await expect(alice.content).toBeFocused()
      }

      await page.keyboard.press('Control+-')
      await isAt('one.typ', 'two')
      await page.keyboard.press('Control+-')
      await isAt('one.typ', 'two')
      await page.keyboard.press('Control+Shift+-')
      await isAt('two.typ', 'tres')
      await page.keyboard.press('Control+Shift+-')
      await isAt('two.typ', 'tres')

      await alice.fileRow('dot.svg').click()
      await expect(page.getByRole('img', { name: 'dot.svg' })).toBeVisible()
      await page.keyboard.press('Control+-')
      await isAt('two.typ', 'tres')

      // The source comes back for it when only the preview is shown.
      await page.getByRole('button', { name: 'Show only the preview' }).click()
      await expect(alice.content).toBeHidden()
      await page.keyboard.press('Control+-')
      await isAt('one.typ', 'two')
    })

    test('⌃- opens the only file again after it is closed', async ({ startSession }) => {
      const [alice] = await startSession({ 'one.typ': 'one\ntwo' }, 'Alice')
      const { page } = alice
      await onMac(page)
      if (vim) await alice.useVim()
      await alice.open('one.typ')
      await alice.goToEndOf(2)
      await page.getByRole('button', { name: 'Close one.typ' }).click()
      await expect(alice.content).toBeHidden()
      await page.keyboard.press('Control+-')
      await expect(page.locator('.cm-activeLine')).toHaveText('two')
      await expect(alice.content).toBeFocused()
    })

    test('⌘F8 and ⌘⇧F8 go through the changes, ⌘\' opens one and ⌘" opens them all', async ({ startSession }) => {
      const [alice] = await startSession({ 'main.typ': 'One\nTwo\nThree\nFour\nFive\nSix' }, 'Alice')
      const { page } = alice
      await onMac(page)
      await alice.open('main.typ')
      await alice.typeAtEndOf(2, '!')
      await alice.deleteLastCharacters(4, '\nFour'.length)
      await alice.deleteLastCharacters(5, '\nSix'.length)
      await expect.poll(() => alice.markedLines()).toEqual(['2 changed', '4 removed', '4 removedBelow'])
      await alice.seesSaved()
      if (vim) await alice.useVim()
      await alice.open('main.typ')
      await alice.content.locator('.cm-line').first().click()
      const isOnLine = (line: number) => expect(page.getByText(`Ln ${line},`)).toBeVisible()
      const press = (keys: string) => page.keyboard.press(keys)

      await press("Meta+'")
      expect(await alice.openedChange()).toEqual({ before: [], after: [] })
      await press('Meta+F8')
      await isOnLine(2)
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: ['Two'], after: ['Two!'] })
      await press('Meta+F8')
      await isOnLine(4)
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: ['Four', 'Six'], after: [] })
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: [], after: [] })
      await press('ArrowUp')
      await isOnLine(3)
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: ['Four'], after: [] })
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: [], after: [] })
      await press('ArrowDown')
      await isOnLine(4)
      await press('Meta+F8')
      await isOnLine(2)
      await press('Meta+Shift+F8')
      await isOnLine(4)
      await press('Meta+Shift+F8')
      await isOnLine(2)

      await press('Meta+Shift+"')
      await expect.poll(() => alice.openedChange()).toEqual({ before: ['Two', 'Four', 'Six'], after: ['Two!'] })
      await press("Meta+'")
      await expect.poll(() => alice.openedChange()).toEqual({ before: ['Four', 'Six'], after: [] })
      await press('Meta+Shift+"')
      await press('Meta+Shift+"')
      await expect.poll(() => alice.openedChange()).toEqual({ before: [], after: [] })
      await press('Meta+Shift+"')
      await press('Escape')
      await expect.poll(() => alice.openedChange()).toEqual({ before: [], after: [] })
    })
  })
}

test('⌃- does not open a deleted file', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'one', 'two.typ': 'uno' }, 'Alice')
  const { page } = alice
  await onMac(page)
  await alice.open('one.typ')
  await alice.fileRow('one.typ').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Delete/ }).click()
  await page.getByRole('button', { name: 'Delete file' }).click()
  await expect(alice.content).toBeHidden()
  const url = page.url().replace('/one.typ', '')
  await expect(page).toHaveURL(url)
  await page.keyboard.press('Control+-')
  await page.waitForTimeout(300)
  expect(page.url()).toBe(url)
})

test('⌃- from only the preview goes to the last place, not to an older search result in the same file', async ({ startSession }) => {
  const [alice] = await startSession({ 'one.typ': 'a\nb\nneedle\nd\ne\nf\ng\nplace\ni' }, 'Alice')
  const { page } = alice
  await onMac(page)
  await alice.useVim()
  await alice.open('one.typ')
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.type('needle')
  await page.getByRole('dialog').getByRole('menuitem', { name: 'needle' }).click()
  await expect(page.locator('.cm-activeLine')).toHaveText('needle')
  await expect(alice.content).toBeFocused()
  await page.keyboard.type('8Ggg')
  await expect(page.locator('.cm-activeLine')).toHaveText('a')
  await page.getByRole('button', { name: 'Show only the preview' }).click()
  await expect(alice.content).toBeHidden()
  await page.keyboard.press('Control+-')
  await expect(page.locator('.cm-activeLine')).toHaveText('place')
})

test('the keys away from macOS', async ({ startSession }) => {
  const [alice] = await startSession(files, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await alice.fileRow('parking.typ').dblclick()
  await expect(tab(alice, 'parking.typ')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Alt+1')
  await expect(tab(alice, 'main.typ')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+Alt+-')
  await expect(tab(alice, 'parking.typ')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+Alt+Shift+-')
  await expect(tab(alice, 'main.typ')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+Alt+b')
  await expect(page.getByRole('button', { name: 'Show preview' })).toBeVisible()
  await page.keyboard.press('Control+Shift+e')
  await expect(alice.fileRow('main.typ')).toBeFocused()
  await page.keyboard.press('Control+Shift+f')
  await expect(page.getByRole('searchbox', { name: 'Search text in every file' })).toBeFocused()
})

test('the new commands work from the command palette', async ({ startSession }) => {
  const [alice] = await startSession(files, 'Alice')
  const { page } = alice
  await alice.open('main.typ')
  await (await command(alice, 'Go to the open file in the file tree')).click()
  await expect(alice.fileRow('main.typ')).toBeFocused()
  await (await command(alice, 'Go to line')).click()
  await expect(page.getByRole('textbox', { name: 'Go to line' })).toBeFocused()
  await (await command(alice, 'Search text in every file')).click()
  await expect(page.getByRole('searchbox', { name: 'Search text in every file' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await (await command(alice, 'Hide the preview')).click()
  await expect(page.getByRole('button', { name: 'Show preview' })).toBeVisible()
})

test('going to the open file scrolls a long tree to it', async ({ startSession }) => {
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`file-${String(i).padStart(3, '0')}.typ`, `Text ${i}`]))
  const [alice] = await startSession(many, 'Alice')
  await alice.open('file-100.typ')
  await alice.page.keyboard.press('Control+Shift+e')
  await expect(alice.fileRow('file-100.typ')).toBeFocused()
  await expect(alice.fileRow('file-100.typ')).toBeInViewport()
})
