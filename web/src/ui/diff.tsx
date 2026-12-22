import * as stylex from '@stylexjs/stylex'
import { Fragment, useMemo, useState } from 'react'
import { Button } from 'react-aria-components'

import { IconButton } from './button'
import { Undo, UnfoldVertical } from './icons'
import { type ChangedLines, type DiffRow, diffRows, type Line, linesIn } from '../lib/diff-rows'
import { cls, shared } from './styles'
import { color, font, radius, text } from './tokens.stylex'

const styles = stylex.create({
  diff: { fontFamily: font.code, fontVariantLigatures: 'none', fontSize: text.body, lineHeight: '22px', paddingBlock: 6, overflow: 'auto', height: '100%' },
  columns: { display: 'grid', gridTemplateColumns: '1fr 1fr' },
  line: { display: 'flex', minHeight: 22 },
  divided: { borderLeftWidth: 1, borderColor: color.line },
  number: { width: 40, flexShrink: 0, paddingRight: 10, textAlign: 'right', color: color.ink3, userSelect: 'none' },
  sign: { width: 16, flexShrink: 0, userSelect: 'none', color: color.ink3 },
  text: { flexGrow: 1, minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', paddingRight: 12 },
  added: { backgroundColor: color.okSoft },
  removed: { backgroundColor: color.badSoft },
  blank: { backgroundColor: color.hover },
  addedWord: { backgroundColor: color.okSoft, borderRadius: radius.inner, boxShadow: `0 0 0 1px ${color.okSoft}` },
  removedWord: { backgroundColor: color.badSoft, borderRadius: radius.inner, boxShadow: `0 0 0 1px ${color.badSoft}` },
  open: { backgroundColor: color.warnSoft },
  openWord: { backgroundColor: color.warnSoft, borderRadius: radius.inner, boxShadow: `0 0 0 1px ${color.warnSoft}` },
  dropped: { opacity: 0.45, textDecorationLine: 'line-through' },
  addedSign: { color: color.ok },
  removedSign: { color: color.bad },
  fold: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    height: 28,
    marginBlock: 4,
    paddingLeft: 24,
    gridColumn: '1 / -1',
    fontFamily: font.ui,
    color: color.ink3,
    backgroundColor: color.hover,
  },
  change: { position: 'relative' },
  undo: {
    position: 'absolute',
    top: 0,
    right: 6,
    zIndex: 1,
    borderRadius: radius.control,
    backgroundColor: color.card,
    opacity: { default: 0, [stylex.when.ancestor(':hover')]: 1, ':focus-within': 1, '@media (hover: none)': 1 },
  },
  foldHovered: { color: color.ink, backgroundColor: color.pressed },
})

export type Tone = 'plain' | 'added' | 'removed' | 'open' | 'picked' | 'dropped'

const tones = {
  plain: { sign: '', line: null, word: null, mark: null },
  added: { sign: '+', line: styles.added, word: styles.addedWord, mark: styles.addedSign },
  removed: { sign: '−', line: styles.removed, word: styles.removedWord, mark: styles.removedSign },
  // The sides of a conflict: neither is the old one, so they look alike until one is picked.
  open: { sign: '', line: styles.open, word: styles.openWord, mark: null },
  picked: { sign: '✓', line: styles.added, word: styles.addedWord, mark: styles.addedSign },
  dropped: { sign: '', line: styles.dropped, word: null, mark: null },
}

export function CodeLine({ line, tone, divided }: { line?: Line; tone: Tone; divided?: boolean }) {
  const look = tones[tone]
  return (
    <div {...stylex.props(styles.line, divided && styles.divided, line ? look.line : styles.blank)}>
      <span {...stylex.props(styles.number)}>{line?.number}</span>
      <span {...stylex.props(styles.sign, look.mark)}>{line && look.sign}</span>
      <span {...stylex.props(styles.text)}>
        {line?.spans.map((span, i) =>
          span.changed ? (
            <span key={i} {...stylex.props(look.word)}>
              {span.text}
            </span>
          ) : (
            <Fragment key={i}>{span.text}</Fragment>
          ),
        )}
      </span>
    </div>
  )
}

export function Fold({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <Button onPress={onOpen} className={(s) => cls(styles.fold, s.isHovered && styles.foldHovered, s.isFocusVisible && shared.focusInset)}>
      <UnfoldVertical size={13} />
      {count} unchanged lines
    </Button>
  )
}

const CONTEXT = 3
export type Block = { start: number; rows: DiffRow[]; folded: boolean }

/** Cuts the rows into changes with some lines around them, and the long unchanged runs between. */
export function cutBlocks(rows: DiffRow[]): Block[] {
  const near = rows.map((_, i) => rows.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some((r) => !r.same))
  const found: Block[] = []
  rows.forEach((row, i) => {
    const last = found.at(-1)
    if (last && last.folded === !near[i]) last.rows.push(row)
    else found.push({ start: i, rows: [row], folded: !near[i] })
  })
  // Folding a line or two saves nothing.
  return found.map((b) => (b.rows.length < 4 ? { ...b, folded: false } : b))
}

type Props = {
  before: string
  after: string
  /** One column with removed lines above added ones, or the two versions side by side. */
  layout?: 'unified' | 'split'
  /** For the two sides of a conflict in `split`: neither is the older one, so both are marked alike. */
  isConflict?: boolean
  /** Offers to take back single changes, in `unified`. */
  onUndo?: (change: ChangedLines) => void
}

export function Diff({ before, after, layout = 'unified', isConflict = false, onUndo }: Props) {
  const found = useMemo(() => cutBlocks(diffRows(before, after)), [before, after])
  const [opened, setOpened] = useState<Set<number>>(new Set())

  return (
    <div {...stylex.props(styles.diff)}>
      <div {...stylex.props(layout === 'split' && styles.columns)}>
        {found.map((block) =>
          block.folded && !opened.has(block.start) ? (
            <Fold key={block.start} count={block.rows.length} onOpen={() => setOpened(new Set(opened).add(block.start))} />
          ) : (
            <Fragment key={block.start}>{layout === 'split' ? splitRows(block, isConflict) : unifiedRows(block, onUndo)}</Fragment>
          ),
        )}
      </div>
    </div>
  )
}

/** A text on its own, with nothing to compare it to. */
export function PlainText({ text }: { text: string }) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text])
  return (
    <div {...stylex.props(styles.diff)}>
      {lines.map((line, i) => (
        <CodeLine key={i} line={{ number: i + 1, spans: [{ text: line, changed: false }] }} tone="plain" />
      ))}
    </div>
  )
}

function splitRows({ rows, start }: Block, isConflict: boolean) {
  return rows.map((row, i) => (
    <Fragment key={start + i}>
      <CodeLine line={row.before} tone={row.same ? 'plain' : isConflict ? 'open' : 'removed'} />
      <CodeLine line={row.after} tone={row.same ? 'plain' : isConflict ? 'open' : 'added'} divided />
    </Fragment>
  ))
}

function unifiedRows({ rows, start }: Block, onUndo: Props['onUndo']) {
  const out = []
  for (let i = 0; i < rows.length; ) {
    if (rows[i].same) {
      out.push(<CodeLine key={start + i} line={rows[i].after} tone="plain" />)
      i++
      continue
    }
    const from = i
    while (i < rows.length && !rows[i].same) i++
    const run = rows.slice(from, i)
    const change = linesIn(rows, from, i)
    out.push(
      <div key={start + from} {...stylex.props(styles.change, stylex.defaultMarker())}>
        {run.map((r, j) => r.before && <CodeLine key={`${j}-`} line={r.before} tone="removed" />)}
        {run.map((r, j) => r.after && <CodeLine key={`${j}+`} line={r.after} tone="added" />)}
        {onUndo && (
          <span {...stylex.props(styles.undo)}>
            <IconButton label="Undo this change" size="sm" side="left" onPress={() => onUndo(change)}>
              <Undo size={14} />
            </IconButton>
          </span>
        )}
      </div>,
    )
  }
  return out
}
