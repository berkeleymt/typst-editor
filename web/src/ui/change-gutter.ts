import { foldedRanges } from '@codemirror/language'
import { type EditorState, type Extension, type Range, RangeSet, StateField } from '@codemirror/state'
import { type BlockInfo, EditorView, gutter, GutterMarker } from '@codemirror/view'

import { changeAt, changes } from '../lib/changes'
import { closeChange, isOldLines, openChange, toggleChange } from './open-change'
import { color, motion } from './tokens.stylex'

type Kind = 'added' | 'changed' | 'removed' | 'removedBelow' | 'hidden' | 'oldEdited' | 'oldDeleted'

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
    if (this.kind === 'oldEdited' || this.kind === 'oldDeleted') bar.className = `cm-oldBar cm-${this.kind}`
    else if (this.kind === 'hidden') bar.className = 'cm-change cm-change-changed cm-change-hidden'
    else bar.className = `cm-change cm-change-${this.kind}`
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
  /** On a folded line that has changes hidden in it. */
  hidden: new Bar('hidden'),
  /** Beside the original lines of an open change, which others replaced. */
  oldEdited: new Bar('oldEdited'),
  /** The same, with nothing in their place. */
  oldDeleted: new Bar('oldDeleted'),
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

const bar = { position: 'absolute', insetBlock: '0', left: '0', width: '6px', zIndex: '1' }

const look = EditorView.theme({
  // As wide with nothing to show, so the text doesn't move when something changes.
  // The mark for deleted lines reaches past the gutter.
  '.cm-changeGutter': { width: '8px', overflow: 'visible' },
  '.cm-changeGutter .cm-gutterElement': { position: 'relative' },
  '.cm-change': { ...bar, transition: `width ${motion.quick}` },
  '.cm-change-near': { width: '8px' },
  // Easier to hit than the mark itself: reaches over the space left of the line numbers.
  '.cm-change::after': { content: '""', position: 'absolute', insetBlock: '0', left: '0', width: '16px' },
  '.cm-change-added': { backgroundColor: color.diffAdded },
  '.cm-change-changed': { backgroundColor: color.diffEdited },
  '.cm-change-removed, .cm-change-removedBelow': { width: '12px', height: '4px', backgroundColor: color.diffDeleted },
  '.cm-change-removed.cm-change-near, .cm-change-removedBelow.cm-change-near': { width: '16px' },
  '.cm-change-removed::after, .cm-change-removedBelow::after': { insetBlock: '-5px' },
  '.cm-change-removed': { insetBlock: '-2px auto' },
  '.cm-change-removedBelow': { insetBlock: 'auto 0' },
  '.cm-shownAbove .cm-change-removed, .cm-shownBelow .cm-change-removedBelow': { display: 'none' },
  '.cm-oldBar': bar,
  '.cm-oldEdited': { backgroundColor: color.diffEdited },
  '.cm-oldDeleted': { backgroundImage: `linear-gradient(0deg, transparent 50%, ${color.diffDeleted} 50%)`, backgroundSize: '2px 2px' },
})

/** Widens the marks of the whole change under the pointer. */
function near(gutter: Element, target: Element | null) {
  for (const mark of gutter.querySelectorAll('.cm-change-near')) mark.classList.remove('cm-change-near')
  const mark = target?.closest('.cm-change')
  if (!mark) return
  mark.classList.add('cm-change-near')
  if (!mark.matches('.cm-change-added, .cm-change-changed')) return
  for (const step of ['previousElementSibling', 'nextElementSibling'] as const) {
    let line = mark.parentElement![step]
    for (let next; (next = line?.querySelector('.cm-change-added, .cm-change-changed')); line = line![step]) next.classList.add('cm-change-near')
  }
}

/** A bar for a folded line that has changes hidden in it, unless it has one of its own. */
function hiddenChange({ state }: EditorView, line: BlockInfo, shown: readonly GutterMarker[]): GutterMarker | null {
  if (shown.includes(bars.added) || shown.includes(bars.changed)) return null
  return firstHidden(state, line) ? bars.hidden : null
}

/** The first mark inside a folded line. */
function firstHidden(state: EditorState, { from, to }: BlockInfo) {
  const { to: end } = state.doc.lineAt(from)
  let first: { at: number; isBelow: boolean } | null = null
  if (to > end)
    state.field(marks).between(end + 1, to, (at, _, marker) => {
      first = { at, isBelow: marker === bars.removedBelow }
      return false
    })
  return first as { at: number; isBelow: boolean } | null
}

/** The change a mark stands for; the first one inside, for a folded line's mark for what it hides. */
function clicked(view: EditorView, mark: Element) {
  const { top, bottom } = mark.parentElement!.getBoundingClientRect()
  const block = view.lineBlockAtHeight((top + bottom) / 2 - view.documentTop)
  const { state } = view
  const { at, isBelow } = (mark.matches('.cm-change-hidden') && firstHidden(state, block)) || {
    at: block.from,
    isBelow: mark.matches('.cm-change-removedBelow'),
  }
  return changeAt(state, state.doc.lineAt(at).number, isBelow)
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
    widgetMarker: (_, widget) => (isOldLines(widget) ? (widget.isEdited ? bars.oldEdited : bars.oldDeleted) : null),
    lineMarkerChange: ({ startState, state }) => foldedRanges(startState) !== foldedRanges(state),
    domEventHandlers: {
      mousedown(view, _, event) {
        const target = event.target as Element
        if (target.closest('.cm-oldBar')) {
          const { clientY } = event as MouseEvent
          const beside = [...view.contentDOM.querySelectorAll('.cm-oldLines')].find((lines) => clientY < lines.getBoundingClientRect().bottom)
          if (beside) closeChange(view, beside)
          return true
        }
        const mark = target.closest('.cm-change')
        const change = mark && (event as MouseEvent).button === 0 && clicked(view, mark)
        if (change) toggleChange(view, change)
        // Leaves the cursor where it is.
        return !!change
      },
      mouseover(view, _, event) {
        near(view.dom.querySelector('.cm-changeGutter')!, event.target as Element)
        return false
      },
      mouseout(view) {
        near(view.dom.querySelector('.cm-changeGutter')!, null)
        return false
      },
    },
  }),
]
