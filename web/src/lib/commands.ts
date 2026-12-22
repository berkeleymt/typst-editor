/**
 * The one list of things a screen can do. The command palette, keyboard
 * shortcuts and vim's `:` commands are all views of it.
 */
import { Vim } from '@replit/codemirror-vim'
import { useEffect, useRef } from 'react'

export type Command = {
  id: string
  title: string
  /** `mod` is ⌘ on macOS and Ctrl elsewhere, e.g. `mod+shift+p`. */
  shortcut?: string
  /** Vim `:` names, e.g. `['commit', 'w']`. */
  ex?: string[]
  /** Left out of the palette and ignored by shortcuts when false. */
  enabled?: boolean
  run: () => void
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** The shortcut as people read it: `⌘⇧P` or `Ctrl+Shift+P`. */
export function formatShortcut(shortcut: string): string {
  const parts = shortcut.split('+')
  const key = parts.pop()!.toUpperCase()
  if (isMac) {
    const symbols: Record<string, string> = { mod: '⌘', shift: '⇧', alt: '⌥' }
    return parts.map((p) => symbols[p] ?? p).join('') + key
  }
  const names: Record<string, string> = { mod: 'Ctrl', shift: 'Shift', alt: 'Alt' }
  return [...parts.map((p) => names[p] ?? p), key].join('+')
}

export function matches(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>, shortcut: string): boolean {
  const parts = shortcut.split('+')
  const key = parts.pop()!
  return (
    event.key.toLowerCase() === key &&
    (isMac ? event.metaKey : event.ctrlKey) === parts.includes('mod') &&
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
      Vim.defineEx(name, name, () => {
        const command = latest.current.find((c) => c.ex?.includes(name))
        if (command && command.enabled !== false) command.run()
      })
    }
  }, [exNames])
}
