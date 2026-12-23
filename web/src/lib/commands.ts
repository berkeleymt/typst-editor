/**
 * The one list of things a screen can do. The command palette, keyboard
 * shortcuts and vim's `:` commands are all views of it.
 */
import { type CodeMirror, Vim } from '@replit/codemirror-vim'
import { useEffect, useRef } from 'react'

import { vimProblem } from './vim'

export type Command = {
  id: string
  title: string
  /** `mod` is ⌘ on macOS and Ctrl elsewhere, `ctrl` is Ctrl everywhere, e.g. `mod+shift+p`. */
  shortcut?: string
  /** Vim `:` names, e.g. `['commit', 'w']`. */
  ex?: string[]
  /** For `:name argument`. Gives a message when that can't be done. */
  runWith?: (argument: string) => string | undefined
  /** Left out of the palette and ignored by shortcuts when false. */
  enabled?: boolean
  run: () => void
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

const PUNCTUATION: Record<number, string> = { 173: '-', 189: '-', 222: "'" }
/** What the key types by itself: with Shift or Option held, `event.key` is another character. */
const unmodified = (keyCode: number) => PUNCTUATION[keyCode] ?? (/^[A-Z0-9]$/.test(String.fromCharCode(keyCode)) ? String.fromCharCode(keyCode).toLowerCase() : null)

export function matches(event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>, shortcut: string): boolean {
  const parts = shortcut.split('+')
  const key = parts.pop()!
  return (
    (event.key.toLowerCase() === key || unmodified(event.keyCode) === key) &&
    event.metaKey === (isMac && parts.includes('mod')) &&
    event.ctrlKey === (parts.includes('ctrl') || (!isMac && parts.includes('mod'))) &&
    event.shiftKey === parts.includes('shift') &&
    event.altKey === parts.includes('alt')
  )
}

/** Makes the commands' shortcuts and vim `:` names work while the component is mounted. */
export function useCommands(commands: Command[]) {
  const latest = useRef(commands)
  useEffect(() => {
    latest.current = commands
  })

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const command = latest.current.find((c) => c.shortcut && c.enabled !== false && matches(event, c.shortcut))
      if (!command) return
      // Ours win over the browser's (print, save page) and the editor's.
      event.preventDefault()
      event.stopPropagation()
      command.run()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [])

  // Vim's `:` names are registered once per name and look the command up when used.
  const exNames = commands.flatMap((c) => c.ex ?? []).join(' ')
  useEffect(() => {
    for (const name of exNames.split(' ').filter(Boolean)) {
      Vim.defineEx(name, name, (cm, { argString = '' }) => {
        // `:e!` is `:e` here: there is nothing unsaved to drop.
        const argument = argString.replace(/^!/, '').trim()
        const named = latest.current.filter((c) => c.ex?.includes(name) && c.enabled !== false)
        const withArgument = argument ? named.find((c) => c.runWith) : undefined
        // `:edit` alone starts editing when that's possible.
        if (!withArgument) return (named.find((c) => !c.runWith) ?? named[0])?.run()
        const problem = withArgument.runWith?.(argument)
        if (problem) vimProblem(cm as unknown as CodeMirror, problem)
      })
    }
  }, [exNames])
}
