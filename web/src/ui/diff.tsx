import * as stylex from '@stylexjs/stylex'
import { Fragment, type ReactNode, useMemo, useState } from 'react'
import { Button } from 'react-aria-components'

import { UnfoldVertical } from './icons'
import { type ConflictRow, conflictRows } from '../lib/conflict-rows'
import { type DiffRow, diffRows, type Line } from '../lib/diff-rows'
import { cls, shared } from './styles'
import { KeepButtons, type Keep } from './conflicts'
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
  theirs: { backgroundColor: color.accentSoft },
  theirsWord: { backgroundColor: color.accentSoft, borderRadius: radius.inner, boxShadow: `0 0 0 1px ${color.accentSoft}` },
  side: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, minHeight: 28, paddingLeft: 56, paddingRight: 12, color: color.ink3 },
  sideName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginRight: 12 },
  sideButtons: { display: 'inline-flex', gap: 8, flexShrink: 0, fontFamily: font.ui },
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
  foldHovered: { color: color.ink, backgroundColor: color.pressed },
})

type Tone = 'plain' | 'added' | 'removed' | 'open' | 'mine' | 'theirs'

const tones = {
  plain: { sign: '', line: null, word: null, mark: null },
  added: { sign: '+', line: styles.added, word: styles.addedWord, mark: styles.addedSign },
  removed: { sign: '−', line: styles.removed, word: styles.removedWord, mark: styles.removedSign },
  // The sides of a conflict: neither is the old one, so they look alike.
  open: { sign: '', line: styles.open, word: styles.openWord, mark: null },
  mine: { sign: '', line: styles.added, word: styles.addedWord, mark: null },
  theirs: { sign: '', line: styles.theirs, word: styles.theirsWord, mark: null },
}

function CodeLine({ line, tone, divided }: { line?: Line; tone: Tone; divided?: boolean }) {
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

function Fold({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <Button onPress={onOpen} className={(s) => cls(styles.fold, s.isHovered && styles.foldHovered, s.isFocusVisible && shared.focusInset)}>
      <UnfoldVertical size={13} />
      {count} unchanged lines
    </Button>
  )
}

const CONTEXT = 3
type Block<Row> = { start: number; rows: Row[]; folded: boolean }

/** Cuts the rows into changes with some lines around them, and the long unchanged runs between. */
function cutBlocks<Row extends DiffRow>(rows: Row[]): Block<Row>[] {
  const near = rows.map((_, i) => rows.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some((r) => !r.same))
  const found: Block<Row>[] = []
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
  /** For the two sides of a conflict: neither is the older one, so both are marked alike. */
  isConflict?: boolean
}

/** The two versions side by side. */
export function Diff({ before, after, isConflict = false }: Props) {
  const rows = useMemo(() => diffRows(before, after), [before, after])
  const [mine, theirs] = isConflict ? (['open', 'open'] as const) : (['removed', 'added'] as const)
  return <Columns rows={rows}>{(row) => <Sides row={row} mine={mine} theirs={theirs} />}</Columns>
}

/** A text with conflicts in it as its two versions side by side. */
export function Conflicts({ text, onKeep }: { text: string; /** Leave out where it can only be read. */ onKeep?: (line: number, keep: Keep) => void }) {
  const rows = useMemo(() => conflictRows(text), [text])
  const head = (side: 'mine' | 'theirs', name: string, line: number) => (
    <div {...stylex.props(styles.side, side === 'mine' ? styles.added : styles.theirs, side === 'theirs' && styles.divided)}>
      <span {...stylex.props(styles.sideName)}>{name}</span>
      {onKeep && (
        <span role="group" aria-label={side === 'mine' ? 'Conflict, this session' : 'Conflict, other version'} {...stylex.props(styles.sideButtons)}>
          <KeepButtons side={side} onKeep={(keep) => onKeep(line, keep)} />
        </span>
      )}
    </div>
  )
  return (
    <Columns<ConflictRow> rows={rows}>
      {(row) =>
        row.starts ? (
          <>
            {head('mine', row.starts.mine, row.starts.line)}
            {head('theirs', row.starts.theirs, row.starts.line)}
          </>
        ) : (
          <Sides row={row} mine="mine" theirs="theirs" />
        )
      }
    </Columns>
  )
}

function Columns<Row extends DiffRow>({ rows, children }: { rows: Row[]; children: (row: Row) => ReactNode }) {
  const found = useMemo(() => cutBlocks(rows), [rows])
  const [opened, setOpened] = useState<Set<number>>(new Set())

  return (
    <div {...stylex.props(styles.diff)}>
      <div {...stylex.props(styles.columns)}>
        {found.map((block) =>
          block.folded && !opened.has(block.start) ? (
            <Fold key={block.start} count={block.rows.length} onOpen={() => setOpened(new Set(opened).add(block.start))} />
          ) : (
            <Fragment key={block.start}>
              {block.rows.map((row, i) => (
                <Fragment key={block.start + i}>{children(row)}</Fragment>
              ))}
            </Fragment>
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

function Sides({ row, mine, theirs }: { row: DiffRow; mine: Tone; theirs: Tone }) {
  return (
    <>
      <CodeLine line={row.before} tone={row.same ? 'plain' : mine} />
      <CodeLine line={row.after} tone={row.same ? 'plain' : theirs} divided />
    </>
  )
}
