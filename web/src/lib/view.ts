import { foldedRanges, foldEffect } from '@codemirror/language'
import { EditorSelection, type EditorState, type SelectionRange, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import * as Y from 'yjs'

import { foldOfSection } from './typst-folding'

/** Which text a place is in: a document that is still edited, or the contents of a file, which never change. */
export type TextId = { document: string } | { path: string; blob: string }

/** A place in a text. One in a document stays at the same characters whatever is typed around it. */
type Point = { document: string; at: unknown } | { path: string; blob: string; at: number }
/** What is typed right at an end of a fold later is between these two. */
type End = { inside: Point; outside: Point }
type Fold = { from: End; to: End }
type Selection = { anchor: Point; head: Point }

/** How a tab was when it was last left. */
export type View = { kind: 'new' } | { kind: 'left'; cursor: Selection; others: Selection[]; top: Point; folds: Fold[] }

/** The text an editor shows, for saving places in it. */
export type ShownText = { id: TextId; text: Y.Text }

/** `side` is the character it stays with: the one before it when negative. */
function pointAt({ id, text }: ShownText, at: number, side = 0): Point {
  if ('blob' in id) return { ...id, at }
  return { ...id, at: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, at, side)) }
}

/** Null when it is in another text than the one shown now. */
function offsetOf({ id, text }: ShownText, point: Point): number | null {
  if ('blob' in point) return 'blob' in id && id.path === point.path && id.blob === point.blob ? point.at : null
  if (!('document' in id) || id.document !== point.document) return null
  const found = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(point.at), text.doc!)
  return found?.type === text ? found.index : null
}

export function readView(editor: EditorView, shown: ShownText): View {
  const { state } = editor
  // What others type right at an end of it isn't selected.
  const selection = ({ anchor, head }: SelectionRange) => ({ anchor: pointAt(shown, anchor, anchor > head ? -1 : 0), head: pointAt(shown, head, head > anchor ? -1 : 0) })
  const { left, top } = editor.scrollDOM.getBoundingClientRect()
  const isAtTop = editor.scrollDOM.scrollTop === 0
  const folds: Fold[] = []
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    folds.push({ from: { inside: pointAt(shown, from), outside: pointAt(shown, from, -1) }, to: { inside: pointAt(shown, to, -1), outside: pointAt(shown, to) } })
  })
  return {
    kind: 'left',
    cursor: selection(state.selection.main),
    others: state.selection.ranges.filter((range) => range !== state.selection.main).map(selection),
    // The row at the top rather than its line, which can be a whole paragraph.
    top: pointAt(shown, isAtTop ? 0 : editor.posAtCoords({ x: Math.max(left, editor.contentDOM.getBoundingClientRect().left) + 1, y: top + 1 }, false)),
    folds,
  }
}

/** What puts an editor that shows `shown` back as it was, or null if there is nothing to go back to. */
export function restoring(state: EditorState, shown: ShownText, view: View): (TransactionSpec & { scrollTo?: ReturnType<typeof EditorView.scrollIntoView> }) | null {
  if (view.kind === 'new') return null
  const offset = (point: Point) => {
    const at = offsetOf(shown, point)
    return at === null ? null : Math.min(at, state.doc.length)
  }
  const [main, ...others] = [view.cursor, ...view.others].map(({ anchor, head }) => {
    const [a, h] = [offset(anchor), offset(head)]
    return a === null || h === null ? null : EditorSelection.range(a, h)
  })
  if (!main) return null
  const ranges = [main, ...others.filter((range) => range !== null)]
  const top = offset(view.top)
  return {
    selection: EditorSelection.create(ranges),
    effects: view.folds.flatMap((fold) => {
      const [from, to, heading, grownTo] = [fold.from.inside, fold.to.inside, fold.from.outside, fold.to.outside].map(offset)
      if (from === null || to === null || heading === null || grownTo === null || from >= to) return []
      // As when others type while it is open: a section stays folded whole, unless that hides the cursor.
      const next = foldOfSection(state, heading, ranges.some(({ head }) => head === to) ? to : grownTo) ?? { from, to }
      return next.from < next.to ? [foldEffect.of(next)] : []
    }),
    scrollTo: top ? EditorView.scrollIntoView(top, { y: 'start', yMargin: 0 }) : undefined,
  }
}
