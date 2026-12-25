import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import type { BufferFile } from '@/lib/diff-buffer'
import { nameOf, parentOf } from '@/lib/paths'
import { LinkButton } from './button'
import { ChevronRight, FileIcon } from './icons'
import { Kbd } from './kbd'
import { LineCounts } from './line-counts'
import { cls, shared } from './styles'
import { color, font, radius, text } from './tokens.stylex'

/** How much higher a file's row is than a line of code: room around the bar, and in it. */
export const ROW_SPACE = 10

const styles = stylex.create({
  // Its name is in line with the text, and what is before it in line with the line numbers.
  row: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    paddingBlock: ROW_SPACE / 2,
    paddingInlineStart: 'calc(var(--numbers) + 4px)',
    paddingInlineEnd: 14,
    backgroundColor: color.panel,
    fontFamily: font.ui,
    fontSize: text.code,
    fontVariantLigatures: 'none',
    lineHeight: 'round(1.65em, 2px)',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    // A selection of the text around it isn't one of its name.
    userSelect: 'none',
    '--actions': { default: 'var(--current, 0)', ':hover': '1' },
    '--bar': { default: `var(--picked, ${color.currentLine})`, ':hover': `var(--picked, ${color.hover})` },
  },
  // Fills the line it is in, and goes over the line numbers beside it.
  inLine: { position: 'absolute', insetBlock: 0, left: 'calc(-1 * var(--numbers))', right: 0 },
  bar: { position: 'absolute', insetBlock: 3, insetInline: 6, borderWidth: 1, borderStyle: 'solid', borderColor: `var(--edge, ${color.line})`, borderRadius: radius.control, backgroundColor: 'var(--bar)' },
  arrow: { position: 'absolute', display: 'grid', placeItems: 'center', left: 'calc(var(--numbers) - 42px)', width: 18, height: '1lh', color: color.ink3 },
  open: { rotate: '90deg' },
  icon: { position: 'absolute', left: 'calc(var(--numbers) - 19px)', width: 16, height: 16, color: color.ink3 },
  // The folder's smaller text would make it a little higher than a line.
  title: { position: 'relative', minWidth: 0, flexGrow: 1, height: '1lh' },
  name: { fontSize: text.body, fontWeight: 550 },
  folder: { marginInlineStart: 8, fontSize: text.small, color: color.ink3 },
  added: { color: color.ok },
  changed: { color: color.changed },
  deleted: { color: color.bad, textDecorationLine: 'line-through' },
  end: { position: 'relative', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, height: '1lh', fontSize: text.small, color: color.ink3 },
  actions: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'default', opacity: { default: 'var(--actions)', ':focus-within': 1, '@media (hover: none)': 1 } },
  keys: { display: 'var(--keys, none)' },
})

/** How a file's name looks, by what happened to the file. */
function lookOf({ kind, status, counts, from }: BufferFile) {
  if (status === 'Added') return styles.added
  if (status === 'Deleted') return styles.deleted
  return kind === 'changed' || status || counts || from ? styles.changed : null
}

/** Opens a file by itself. */
export type FileLink = { label: string; href: string; follow: () => void }

type Props = {
  file: BufferFile
  isOpen: boolean
  onToggle: () => void
  onSelectTo: () => void
  link: FileLink | null
  /** Does what `link` does, for the file the cursor is in. */
  linkKeys?: string
  actions?: ReactNode
}

/** Above the text of an open file, or as the line that a closed one is. What can be done with it shows on the row someone is on. */
export function FileRow({ file, isOpen, onToggle, onSelectTo, link, linkKeys, actions }: Props) {
  const { path, from, status, counts } = file
  const folder = parentOf(path)
  // The color of the name says the rest.
  const words = status === 'Resolved a conflict' || !counts ? status : null
  return (
    <div className={`cm-diff-row ${cls(styles.row, !isOpen && styles.inLine)}`} onMouseDown={(event) => event.shiftKey && event.preventDefault()} onClick={(event) => (event.shiftKey ? onSelectTo() : onToggle())}>
      <span {...stylex.props(styles.bar)} />
      <button
        type="button"
        // A closed file opens with Enter on its line.
        tabIndex={isOpen ? 0 : -1}
        aria-label={path}
        aria-expanded={isOpen}
        onClick={(event) => {
          if (event.shiftKey) return
          event.stopPropagation()
          onToggle()
        }}
        {...stylex.props(styles.arrow)}
      >
        <ChevronRight size={12} {...stylex.props(isOpen && styles.open)} />
      </button>
      <FileIcon name={path} {...stylex.props(styles.icon)} />
      <span title={path} className={cls(styles.title, shared.truncate)}>
        <span {...stylex.props(styles.name, lookOf(file))}>{nameOf(path)}</span>
        {folder && <span {...stylex.props(styles.folder)}>{folder}</span>}
      </span>
      <span {...stylex.props(styles.end)}>
        <span {...stylex.props(styles.actions)} onClick={(event) => event.stopPropagation()}>
          {link && (
            <LinkButton size="xs" variant="ghost" aria-label={`${link.label} ${path}`} href={link.href} onFollow={link.follow}>
              {/* Before the label, which then stays in place when they show. */}
              {linkKeys && (
                <span {...stylex.props(styles.keys)}>
                  <Kbd keys={linkKeys} />
                </span>
              )}
              {link.label}
            </LinkButton>
          )}
          {actions}
        </span>
        {from && <span>Renamed from {from}</span>}
        {words && <span>{words}</span>}
        {counts && <LineCounts {...counts} />}
      </span>
    </div>
  )
}
