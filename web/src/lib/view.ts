import { foldedRanges, foldEffect } from '@codemirror/language'
import { EditorSelection, type EditorState, type SelectionRange, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import * as Y from 'yjs'

import { foldOfSection } from './typst-folding'

/** Which text a place is in: a document that is still edited, the contents of a file, or the file at a commit. The last two never change. */
export type TextId = { document: string } | { path: string; blob: string } | { path: string; commit: string }

/** A place in a text, or the line of a closed file. One in a document stays at the same characters whatever is typed around it. */
export type Point = { closed: string } | { document: string; at: unknown } | { path: string; blob: string; at: number } | { path: string; commit: string; at: number }
/** What is typed right at an end of a fold later is between these two. */
type End = { inside: Point; outside: Point }
type Fold = { from: End; to: End }
type Selection = { anchor: Point; head: Point }

/** How a tab was when it was last left. */
export type Left = {
  kind: 'left'
  cursor: Selection
  others: Selection[]
  top: Point
  /** How far below the top of a file it was, if what is above the file's text was there. */
  above?: number
  /** Each text that was shown, with what was folded in it. */
  folds: { text: TextId; folds: Fold[] }[]
  /** The files as they were listed, of several. */
  files?: { path: string; isClosed: boolean }[]
}
export type View = { kind: 'new' } | Left

/** The text an editor shows, for saving places in it. */
export type ShownText = { id: TextId; text: Y.Text | string }

/** `side` is the character it stays with: the one before it when negative. */
export function pointIn({ id, text }: ShownText, at: number, side = 0): Point {
  if ('document' in id && typeof text !== 'string') return { ...id, at: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, at, side)) }
  return { ...id, at }
}

export function isSameText(a: TextId, b: TextId | Point) {
  if ('document' in a) return 'document' in b && a.document === b.document
  if ('blob' in a) return 'blob' in b && a.path === b.path && a.blob === b.blob
  return 'commit' in b && a.path === b.path && a.commit === b.commit
}

/** Null when it is in another text than the one shown now. */
export function offsetIn({ id, text }: ShownText, point: Point): number | null {
  if ('closed' in point || !isSameText(id, point)) return null
  if (!('document' in point)) return point.at
  if (typeof text === 'string') return null
  const found = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(point.at), text.doc!)
  return found?.type === text ? found.index : null
}

export function selectionsLeft(state: EditorState, pointAt: (pos: number, side?: number) => Point): Pick<Left, 'cursor' | 'others'> {
  // What others type right at an end of it isn't selected.
  const selection = ({ anchor, head }: SelectionRange) => ({ anchor: pointAt(anchor, anchor > head ? -1 : 0), head: pointAt(head, head > anchor ? -1 : 0) })
  const { main, ranges } = state.selection
  return { cursor: selection(main), others: ranges.filter((range) => range !== main).map(selection) }
}

export const foldLeft = (from: number, to: number, pointAt: (pos: number, side?: number) => Point): Fold => ({
  from: { inside: pointAt(from), outside: pointAt(from, -1) },
  to: { inside: pointAt(to, -1), outside: pointAt(to) },
})

/** Null if the cursor's place isn't there. */
export function selectionOf({ cursor, others }: Left, posOf: (point: Point) => number | null): EditorSelection | null {
  const [main, ...rest] = [cursor, ...others].map(({ anchor, head }) => {
    const [a, h] = [posOf(anchor), posOf(head)]
    return a === null || h === null ? null : EditorSelection.range(a, h)
  })
  return main && EditorSelection.create([main, ...rest.filter((range) => range !== null)])
}

/** The start of the row that is `under` pixels below the top edge. The row rather than its line, which can be a whole paragraph. */
export function rowAtTop(editor: EditorView, under = 0) {
  const { left, top } = editor.scrollDOM.getBoundingClientRect()
  return editor.posAtCoords({ x: Math.max(left, editor.contentDOM.getBoundingClientRect().left) + 1, y: top + under + 1 }, false)
}

export function readView(editor: EditorView, shown: ShownText): View {
  const { state } = editor
  const pointAt = (pos: number, side?: number) => pointIn(shown, pos, side)
  const folds: Fold[] = []
  foldedRanges(state).between(0, state.doc.length, (from, to) => void folds.push(foldLeft(from, to, pointAt)))
  return {
    kind: 'left',
    ...selectionsLeft(state, pointAt),
    top: pointAt(editor.scrollDOM.scrollTop === 0 ? 0 : rowAtTop(editor)),
    folds: [{ text: shown.id, folds }],
  }
}

/** What puts an editor that shows `shown` back as it was, or null if there is nothing to go back to. */
export function restoring(state: EditorState, shown: ShownText, view: View): (TransactionSpec & { scrollTo?: ReturnType<typeof EditorView.scrollIntoView> }) | null {
  if (view.kind === 'new') return null
  const posOf = (point: Point) => {
    const at = offsetIn(shown, point)
    return at === null ? null : Math.min(at, state.doc.length)
  }
  const selection = selectionOf(view, posOf)
  if (!selection) return null
  const top = posOf(view.top)
  return {
    selection,
    effects: view.folds.flatMap(({ folds }) =>
      folds.flatMap((fold) => {
        const [from, to, heading, grownTo] = [fold.from.inside, fold.to.inside, fold.from.outside, fold.to.outside].map(posOf)
        if (from === null || to === null || heading === null || grownTo === null || from >= to) return []
        // As when others type while it is open: a section stays folded whole, unless that hides the cursor.
        const next = foldOfSection(state, heading, selection.ranges.some(({ head }) => head === to) ? to : grownTo) ?? { from, to }
        return next.from < next.to ? [foldEffect.of(next)] : []
      }),
    ),
    scrollTo: top ? EditorView.scrollIntoView(top, { y: 'start', yMargin: 0 }) : undefined,
  }
}
