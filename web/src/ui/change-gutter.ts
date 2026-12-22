import { foldedRanges } from '@codemirror/language'
import { type EditorState, type Extension, Facet, RangeSet, StateField, type Text } from '@codemirror/state'
import { type BlockInfo, EditorView, gutter, GutterMarker } from '@codemirror/view'
import { diffLines } from 'diff'

import { color } from './tokens.stylex'

type Kind = 'added' | 'changed' | 'removed' | 'removedBelow'

class Bar extends GutterMarker {
  readonly kind: Kind
  constructor(kind: Kind) {
    super()
    this.kind = kind
  }
  eq(other: Bar) {
    return other.kind === this.kind
  }
  toDOM() {
    const bar = document.createElement('div')
    bar.className = `cm-change cm-change-${this.kind}`
    return bar
  }
}

const bars = {
  added: new Bar('added'),
  changed: new Bar('changed'),
  /** Lines are gone from above this one. */
  removed: new Bar('removed'),
  /** Lines are gone from the end of the file, after this one. */
  removedBelow: new Bar('removedBelow'),
}

// Finding the smallest difference between two very different texts takes too long to do on each key.
// Up to this many lines it stays within a few milliseconds.
const MOST_EDITS = 200

const endWithNewline = (text: string) => (text === '' || text.endsWith('\n') ? text : `${text}\n`)

/** The lines of a text that is empty or ends with a newline, without the empty one after the last newline. */
const linesOf = (text: string) => text.split('\n').slice(0, -1)

type Part = { count: number; added: boolean; removed: boolean }

function compare(before: string, doc: Text): Part[] {
  // A missing final newline isn't a change worth showing.
  const old = endWithNewline(before)
  const now = endWithNewline(doc.toString())
  return diffLines(old, now, { maxEditLength: MOST_EDITS }) ?? roughly(linesOf(old), linesOf(now))
}

/** Everything between the first and the last difference, as one change. */
function roughly(old: string[], now: string[]): Part[] {
  const shorter = Math.min(old.length, now.length)
  let start = 0
  while (start < shorter && old[start] === now[start]) start++
  let end = 0
  while (end < shorter - start && old.at(-1 - end) === now.at(-1 - end)) end++
  return [
    { count: start, added: false, removed: false },
    { count: old.length - start - end, added: false, removed: true },
    { count: now.length - start - end, added: true, removed: false },
  ].filter((part) => part.count > 0)
}

function mark(state: EditorState): RangeSet<GutterMarker> {
  const before = state.facet(original)
  if (before === null) return RangeSet.empty
  const { doc } = state
  const found = []
  let line = 1
  // Lines of the original that are gone from here, and have no new line in their place yet.
  let gone = 0
  const markGone = () => {
    if (gone > 0) found.push(line <= doc.lines ? bars.removed.range(doc.line(line).from) : bars.removedBelow.range(doc.line(doc.lines).from))
    gone = 0
  }
  for (const { count, added, removed } of compare(before, doc)) {
    if (removed) {
      gone = count
    } else if (added) {
      for (const end = line + count; line < end; line++) {
        found.push((gone > 0 ? bars.changed : bars.added).range(doc.line(line).from))
        if (gone > 0) gone--
      }
    } else {
      markGone()
      line += count
    }
  }
  markGone()
  return RangeSet.of(found)
}

const original = Facet.define<string | null, string | null>({ combine: (all) => all[0] ?? null })

const marks = StateField.define<RangeSet<GutterMarker>>({
  create: mark,
  update: (shown, tr) => (tr.docChanged || tr.startState.facet(original) !== tr.state.facet(original) ? mark(tr.state) : shown),
})

const triangle = { width: '6px', height: '8px', backgroundColor: color.bad, clipPath: 'polygon(0 0, 100% 50%, 0 100%)' }

const look = EditorView.theme({
  // As wide with nothing to show, so the text doesn't move when something changes.
  // A triangle above the first line reaches past the gutter.
  '.cm-changeGutter': { width: '6px', overflow: 'visible' },
  '.cm-changeGutter .cm-gutterElement': { position: 'relative' },
  '.cm-change': { position: 'absolute', insetBlock: '0', left: '0', width: '3px' },
  '.cm-change-added': { backgroundColor: color.ok },
  '.cm-change-changed': { backgroundColor: color.accentText },
  '.cm-change-removed': { ...triangle, insetBlock: '-4px auto' },
  '.cm-change-removedBelow': { ...triangle, insetBlock: 'auto 0' },
})

/** A bar for a folded line that has changes hidden in it, unless it has one of its own. */
function hiddenChange({ state }: EditorView, line: BlockInfo, shown: readonly GutterMarker[]): GutterMarker | null {
  if (shown.includes(bars.added) || shown.includes(bars.changed)) return null
  const { to } = state.doc.lineAt(line.from)
  let isHiding = false
  if (line.to > to) state.field(marks).between(to + 1, line.to, () => void (isHiding = true))
  return isHiding ? bars.changed : null
}

/** Marks the lines that differ from `before`: added, changed, or with lines gone next to them. */
export const changeGutter: Extension = [
  marks,
  look,
  gutter({
    class: 'cm-changeGutter',
    markers: (view) => view.state.field(marks),
    lineMarker: hiddenChange,
    lineMarkerChange: ({ startState, state }) => foldedRanges(startState) !== foldedRanges(state),
  }),
]

/** What the text is compared with; null while that isn't known. */
export const compareWith = (before: string | null): Extension => original.of(before?.replace(/\r\n?/g, '\n') ?? null)
