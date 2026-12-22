import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useMemo, useState } from 'react'

import { type Command, formatShortcut } from '@/lib/commands'
import { fuzzyFilter } from '@/lib/fuzzy'
import { cn } from '@/lib/utils'

type Props = {
  /** Start listing commands (`>` typed for you) instead of files. */
  mode: 'files' | 'commands'
  files: string[]
  commands: Command[]
  onOpenFile: (path: string) => void
  /** Offers to create the typed path when no file has it. */
  onCreateFile?: (path: string) => void
  onClose: () => void
}

type Row = { key: string; label: string; hint?: string; run: () => void }

/** Quick open and the command palette in one box: type a file name, or `>` for commands. */
export function Palette({ mode, files, commands, onOpenFile, onCreateFile, onClose }: Props) {
  const [input, setInput] = useState(mode === 'commands' ? '>' : '')
  const [active, setActive] = useState(0)

  const rows = useMemo((): Row[] => {
    if (input.startsWith('>')) {
      const available = commands.filter((c) => c.enabled !== false)
      return fuzzyFilter(available, input.slice(1).trim(), (c) => c.title).map((c) => ({
        key: c.id,
        label: c.title,
        hint: [c.shortcut && formatShortcut(c.shortcut), c.ex?.length && `:${c.ex[0]}`].filter(Boolean).join('  '),
        run: c.run,
      }))
    }
    const typed = input.trim().replace(/^\/+|\/+$/g, '')
    const found = fuzzyFilter(files, typed, (path) => path)
      .slice(0, 50)
      .map((path): Row => ({ key: path, label: path, run: () => onOpenFile(path) }))
    if (onCreateFile && typed && !files.includes(typed)) {
      found.push({ key: '\0create', label: `Create ${typed}`, hint: 'new file', run: () => onCreateFile(typed) })
    }
    return found
  }, [input, files, commands, onOpenFile, onCreateFile])

  const index = Math.min(active, rows.length - 1)

  function choose(row: Row | undefined) {
    if (!row) return
    onClose()
    row.run()
  }

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed top-[15%] left-1/2 z-50 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 overflow-hidden rounded-lg border bg-background shadow-lg sm:max-w-xl"
        >
          <DialogPrimitive.Title className="sr-only">Go to a file or run a command</DialogPrimitive.Title>
          <input
            autoFocus
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              setActive(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActive(Math.min(index + 1, rows.length - 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActive(Math.max(index - 1, 0))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                choose(rows[index])
              }
            }}
            placeholder="Go to file, or type > for commands"
            aria-label="Go to file, or type > for commands"
            role="combobox"
            aria-expanded
            aria-controls="palette-results"
            aria-activedescendant={rows[index] ? `palette-${index}` : undefined}
            className="h-11 w-full border-b bg-transparent px-4 text-sm outline-none placeholder:text-muted-foreground"
          />
          <ul id="palette-results" role="listbox" className="max-h-80 overflow-auto p-1">
            {rows.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">Nothing matches.</li>}
            {rows.map((row, i) => (
              <li
                key={row.key}
                id={`palette-${i}`}
                role="option"
                aria-selected={i === index}
                ref={i === index ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                onMouseMove={() => setActive(i)}
                onClick={() => choose(row)}
                className={cn(
                  'flex cursor-default items-center justify-between gap-4 rounded px-3 py-1.5 text-sm',
                  i === index && 'bg-accent',
                )}
              >
                <span className="truncate">{row.label}</span>
                {row.hint && <span className="shrink-0 font-mono text-xs text-muted-foreground">{row.hint}</span>}
              </li>
            ))}
          </ul>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
