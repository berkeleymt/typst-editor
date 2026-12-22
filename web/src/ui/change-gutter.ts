import { foldedRanges } from '@codemirror/language'
import { type EditorState, type Extension, type Range, RangeSet, StateField } from '@codemirror/state'
import { type BlockInfo, EditorView, gutter, GutterMarker } from '@codemirror/view'

import { changeAt, changes } from '../lib/changes'
import { openChange, toggleChange } from './open-change'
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

function mark(state: EditorState): RangeSet<GutterMarker> {
  const { doc } = state
  const found: Range<GutterMarker>[] = []
  for (const { line, count, before } of state.field(changes)) {
    for (let i = 0; i < count; i++) found.push((i < before.length ? bars.changed : bars.added).range(doc.line(line + i).from))
    if (before.length <= count) continue
    const next = line + count
    found.push(next <= doc.lines ? bars.removed.range(doc.line(next).from) : bars.removedBelow.range(doc.line(doc.lines).from))
  }
  return RangeSet.of(found)
}

const marks = StateField.define<RangeSet<GutterMarker>>({
  create: mark,
  update: (shown, tr) => (tr.startState.field(changes) === tr.state.field(changes) ? shown : mark(tr.state)),
})

const triangle = { content: '""', position: 'absolute', inset: '0', backgroundColor: color.bad, clipPath: 'polygon(0 0, 100% 50%, 0 100%)' }

const look = EditorView.theme({
  // As wide with nothing to show, so the text doesn't move when something changes.
  // A triangle above the first line reaches past the gutter.
  '.cm-changeGutter': { width: '8px', overflow: 'visible' },
  '.cm-changeGutter .cm-gutterElement': { position: 'relative' },
  '.cm-change': { position: 'absolute', insetBlock: '0', left: '0', width: '6px', zIndex: '1' },
  '.cm-change:hover': { width: '8px' },
  // Easier to hit than the mark itself: reaches over the space left of the line numbers.
  '.cm-change::after': { content: '""', position: 'absolute', insetBlock: '0', left: '0', width: '14px' },
  '.cm-change-added': { backgroundColor: color.ok },
  '.cm-change-changed': { backgroundColor: color.changedBar },
  '.cm-change-removed, .cm-change-removedBelow': { width: '8px', height: '10px' },
  '.cm-change-removed:hover, .cm-change-removedBelow:hover': { width: '10px' },
  '.cm-change-removed::before, .cm-change-removedBelow::before': triangle,
  '.cm-change-removed': { insetBlock: '-5px auto' },
  '.cm-change-removedBelow': { insetBlock: 'auto 0' },
})

/** A bar for a folded line that has changes hidden in it, unless it has one of its own. */
function hiddenChange({ state }: EditorView, line: BlockInfo, shown: readonly GutterMarker[]): GutterMarker | null {
  if (shown.includes(bars.added) || shown.includes(bars.changed)) return null
  const { to } = state.doc.lineAt(line.from)
  let isHiding = false
  if (line.to > to) state.field(marks).between(to + 1, line.to, () => void (isHiding = true))
  return isHiding ? bars.changed : null
}

/** The change a mark stands for; the first one inside, for a folded line that has none itself. */
function clicked(view: EditorView, mark: Element) {
  const { top, bottom } = mark.parentElement!.getBoundingClientRect()
  const block = view.lineBlockAtHeight((top + bottom) / 2 - view.documentTop)
  const { doc } = view.state
  const first = doc.lineAt(block.from).number
  const last = doc.lineAt(block.to).number
  const isBelow = mark.classList.contains('cm-change-removedBelow')
  return changeAt(view.state, first, isBelow) ?? view.state.field(changes).find(({ line }) => line > first && line <= last)
}

/** Marks the lines that differ from `before`: added, changed, or with lines gone next to them. Clicking a mark shows the change. */
export const changeGutter: Extension = [
  changes,
  marks,
  openChange,
  look,
  gutter({
    class: 'cm-changeGutter',
    markers: (view) => view.state.field(marks),
    lineMarker: hiddenChange,
    lineMarkerChange: ({ startState, state }) => foldedRanges(startState) !== foldedRanges(state),
    domEventHandlers: {
      mousedown(view, _, event) {
        const mark = (event.target as Element).closest('.cm-change')
        const change = mark && (event as MouseEvent).button === 0 && clicked(view, mark)
        if (change) toggleChange(view, change)
        // Leaves the cursor and the focus where they are.
        return !!change
      },
    },
  }),
]
