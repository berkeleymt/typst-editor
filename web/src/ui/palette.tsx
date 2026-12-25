import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useContext, useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { Autocomplete, AutocompleteStateContext, Collection, Dialog, Header, Input, Link, Menu, MenuItem, MenuSection, SearchField } from 'react-aria-components'

import { FileIcon, FilePlus, Search } from './icons'
import type { Command } from '../lib/commands'
import { fuzzyFilter } from '../lib/fuzzy'
import { nameOf, parentOf } from '../lib/paths'
import { announceTyping } from '../lib/quiet'
import { Overlay } from './dialog'
import { Kbd } from './kbd'
import { follow, RowLink } from './link'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  dialog: { display: 'flex', flexDirection: 'column', width: '100%', minHeight: 0 },
  search: { display: 'flex', alignItems: 'center', gap: 10, height: 50, flexShrink: 0, paddingInline: 16, borderBottomWidth: 1, borderColor: color.line, color: color.ink3 },
  input: { flexGrow: 1, minWidth: 0, height: '100%', fontSize: text.heading, color: color.ink },
  list: { height: 348, minHeight: 0, overflow: 'auto', padding: 6 },
  heading: { paddingInline: 10, paddingBlock: 6, fontSize: text.small, color: color.ink3 },
  row: { height: 36, borderRadius: radius.control, cursor: 'default' },
  content: { display: 'flex', alignItems: 'center', gap: 10, height: '100%', paddingInline: 10 },
  active: { backgroundColor: color.pressed },
  icon: { display: 'grid', color: color.ink3 },
  name: { display: 'flex', alignItems: 'baseline', gap: 8 },
  folder: { color: color.ink3, fontSize: text.small },
  ex: { fontSize: text.micro, color: color.ink3 },
  none: { padding: 32, textAlign: 'center', color: color.ink3 },
  footer: { display: 'flex', flexShrink: 0, gap: 16, paddingBlock: 8, paddingInline: 16, borderTopWidth: 1, borderColor: color.line, fontSize: text.small, color: color.ink3 },
  hint: { display: 'inline-flex', gap: 6 },
  all: { marginLeft: 'auto', color: { default: color.ink3, ':hover': color.ink } },
})

/** `section` is the heading the row is listed under. */
type Row = { section?: string; id: string; label: string; folder?: string; icon?: ReactNode; keys?: string; ex?: string; href?: string; run: () => void }

export type PaletteMode = 'files' | 'text' | 'commands'

type Props = {
  /** Starts listing commands (`>` typed for you) or files, or lists only text in files; null is closed. */
  mode: PaletteMode | null
  files: string[]
  commands: Command[]
  onOpenFile: (path: string) => void
  /** The address of a file, or of a place in one. */
  hrefOf?: (path: string, place?: { line: number; column: number }) => string
  /** Lines in files that have the typed text, listed below the files. */
  lines?: { path: string; line: number; column: number; text: string }[]
  onOpenLine?: (path: string, line: number, column: number) => void
  /** `lines` for the typed text are still on their way. */
  isSearching?: boolean
  /** The typed text changed, for looking up `lines`. */
  onType?: (typed: string) => void
  /** Offers to create the typed path when no file has it. */
  onCreateFile?: (path: string) => void
  /** Shows every match of the typed text in a tab. */
  onShowAll?: (typed: string) => void
  hrefOfAll?: (typed: string) => string
  onClose: () => void
}

/** Quick open and every command, in one box. */
export function Palette({ mode, onClose, ...props }: Props) {
  // What it lists stays the same until it is gone.
  const [last, setLast] = useState(mode)
  if (mode && mode !== last) setLast(mode)
  return (
    <Overlay isOpen={mode !== null} onOpenChange={(open) => !open && onClose()} size="palette">
      <Dialog aria-label="Search, or run a command" className={cls(styles.dialog)}>
        <Contents key={last} {...props} start={last === 'commands' ? '>' : ''} isOnlyText={last === 'text'} onClose={onClose} />
      </Dialog>
    </Overlay>
  )
}

function Contents({ start, isOnlyText, files, commands, lines = [], isSearching = false, onOpenFile, hrefOf, onOpenLine, onType, onCreateFile, onShowAll, hrefOfAll, onClose }: Omit<Props, 'mode'> & { start: string; isOnlyText: boolean }) {
  const [input, setInput] = useState(start)
  useEffect(announceTyping, [input])

  const label = isOnlyText ? 'Search text in every file' : 'Search files and text, or type > for commands'
  const asksForCommands = (typed: string) => typed.startsWith('>') && !isOnlyText
  /** What to look for in files: nothing while commands are listed. */
  const textOf = (typed: string) => (asksForCommands(typed) ? '' : typed)
  let rows: Row[]
  if (asksForCommands(input)) {
    const available = commands.filter((c) => c.enabled !== false)
    rows = fuzzyFilter(available, input.slice(1).trim(), (c) => c.title).map((c) => ({
      id: c.id,
      label: c.title,
      keys: c.shortcut,
      ex: c.ex?.[0],
      run: c.run,
    }))
  } else {
    const typed = input.trim().replace(/^\/+|\/+$/g, '')
    rows = (isOnlyText ? [] : fuzzyFilter(files, typed, (path) => path))
      .slice(0, 50)
      .map((path) => ({
        id: path,
        section: 'Files',
        label: nameOf(path),
        folder: parentOf(path),
        icon: <FileIcon name={path} />,
        href: hrefOf?.(path),
        run: () => onOpenFile(path),
      }))
    if (input.trim().length > 1 && onOpenLine) {
      rows.push(
        ...lines.slice(0, 50).map(({ path, line, column, text }) => ({
          id: `${path}:${line}`,
          section: 'Text in files',
          label: text.trim(),
          folder: `${path}:${line}`,
          icon: <Search size={15} />,
          href: hrefOf?.(path, { line, column }),
          run: () => onOpenLine(path, line, column),
        })),
      )
    }
    // Offered only once there is no better match, so that Enter can't create a file by accident.
    if (onCreateFile && !isOnlyText && !isSearching && typed && !files.includes(typed)) {
      rows.push({ id: '\0create', section: 'New file', label: `Create ${typed}`, icon: <FilePlus size={15} />, run: () => onCreateFile(typed) })
    }
  }

  function choose(id: unknown) {
    const row = rows.find((r) => r.id === id)
    if (!row) return
    // Gone first, as it takes back the focus that a command puts somewhere else.
    flushSync(onClose)
    row.run()
  }

  const all = textOf(input).trim()
  function showAll() {
    if (!all || !onShowAll) return
    flushSync(onClose)
    onShowAll(all)
  }

  return (
    <Autocomplete 
      inputValue={input}
      onInputChange={(text) => {
        setInput(text)
        onType?.(textOf(text))
      }}
    >
      <SearchField aria-label={label} autoFocus className={cls(styles.search)}>
        <Search size={16} />
        <PaletteInput placeholder={label} onEnter={() => choose(rows[0]?.id)} onAll={showAll} onEscape={onClose} />
      </SearchField>
      <Rows rows={rows} none={isSearching ? 'Searching…' : isOnlyText && input.trim().length < 2 ? 'Type what to look for.' : 'Nothing matches.'} onChoose={choose} />
      <div {...stylex.props(styles.footer)}>
        <span {...stylex.props(styles.hint)}>
          <Kbd keys="enter" /> to open
        </span>
        {!isOnlyText && (
          <span {...stylex.props(styles.hint)}>
            <Kbd keys=">" /> for commands
          </span>
        )}
        {all && onShowAll && (
          <Link href={hrefOfAll?.(all)} onClickCapture={follow(showAll)} className={cls(styles.hint, styles.all)}>
            <Kbd keys="mod+enter" /> to show every match in a tab
          </Link>
        )}
      </div>
    </Autocomplete>
  )
}

/** Before anything is typed no row has the focus yet; Enter takes the first, which looks chosen. */
function PaletteInput({ placeholder, onEnter, onAll, onEscape }: { placeholder: string; onEnter: () => void; onAll: () => void; onEscape: () => void }) {
  const focused = useContext(AutocompleteStateContext)?.focusedNodeId
  return (
    <Input
      placeholder={placeholder}
      onKeyDownCapture={(e) => {
        if (e.nativeEvent.isComposing) return
        // One Escape closes, instead of clearing the box first.
        if (e.key === 'Escape') {
          e.stopPropagation()
          onEscape()
        }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          e.stopPropagation()
          onAll()
        } else if (e.key === 'Enter' && !focused) {
          e.preventDefault()
          e.stopPropagation()
          onEnter()
        }
      }}
      className={cls(styles.input)}
    />
  )
}

function Rows({ rows, none, onChoose }: { rows: Row[]; none: string; onChoose: (id: unknown) => void }) {
  const focused = useContext(AutocompleteStateContext)?.focusedNodeId
  const item = (row: Row) => (
    <MenuItem
      textValue={row.label}
      className={(s) => cls(styles.row, (s.isFocused || (!focused && row === rows[0])) && styles.active)}
    >
      <RowLink href={row.href} styles={[styles.content]}>
        {row.icon && <span {...stylex.props(styles.icon)}>{row.icon}</span>}
        <span {...stylex.props(shared.grow, styles.name)}>
          <span {...stylex.props(shared.truncate)}>{row.label}</span>
          {row.folder && <span {...stylex.props(shared.truncate, styles.folder)}>{row.folder}</span>}
        </span>
        {row.ex && <span {...stylex.props(styles.ex)}>:{row.ex}</span>}
        {row.keys && <Kbd keys={row.keys} />}
      </RowLink>
    </MenuItem>
  )
  const sections = [...new Set(rows.map((row) => row.section))]
  return (
    <Menu
      aria-label="Results"
      onAction={onChoose}
      renderEmptyState={() => <p {...stylex.props(styles.none)}>{none}</p>}
      className={cls(styles.list)}
    >
      {sections.map((section) => {
        const inside = rows.filter((row) => row.section === section)
        const items = (
          <Collection key={section} items={inside} dependencies={[focused, rows]}>
            {item}
          </Collection>
        )
        if (!section) return items
        return (
          <MenuSection key={section} id={`\0${section}`}>
            <Header className={cls(styles.heading)}>{section}</Header>
            {items}
          </MenuSection>
        )
      })}
    </Menu>
  )
}
