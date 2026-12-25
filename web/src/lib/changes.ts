import { ChangeSet, type EditorState, type Extension, Facet, StateField, type Text, type Transaction } from '@codemirror/state'

import { compareLines } from './compare'

/** Lines that differ from the original. */
export type Change = {
  /** The first of the new lines, counting from 1; if there are none, the line that follows the ones that are gone. */
  line: number
  /** How many new lines there are. */
  count: number
  /** The lines they replace, and where the first of those was, counting from 0. */
  before: string[]
  lineBefore: number
}

/** A missing final newline isn't a change worth showing. */
const linesOf = (text: string) => (text ? text.replace(/\n$/, '').split('\n') : [])

function compare(original: string, doc: Text): Change[] {
  const old = linesOf(original)
  return compareLines(old, linesOf(doc.toString())).map(({ fromA, toA, fromB, toB }) => ({ line: fromB + 1, count: toB - fromB, before: old.slice(fromA, toA), lineBefore: fromA }))
}

/** What the text is compared with; null while that isn't known. */
export const original = Facet.define<string | null, string | null>({ combine: (all) => all[0] ?? null })

export const compareWith = (before: string | null): Extension => original.of(before?.replace(/\r\n?/g, '\n') ?? null)

const find = (state: EditorState) => {
  const before = state.facet(original)
  return before === null ? [] : compare(before, state.doc)
}

export const changes = StateField.define<Change[]>({
  create: find,
  update: (found, tr) => (tr.docChanged || tr.startState.facet(original) !== tr.state.facet(original) ? find(tr.state) : found),
})

/** The change that is marked at a line; with `isBelow`, the lines gone from after it at the end of the file. */
export function changeAt(state: EditorState, line: number, isBelow = false): Change | undefined {
  const all = state.field(changes)
  return (
    (isBelow ? all.find((change) => change.line > state.doc.lines) : undefined) ??
    all.find((change) => line >= change.line && line < change.line + change.count) ??
    all.find((change) => change.before.length > change.count && change.line + change.count === line)
  )
}

/** What is left of a change after an edit: the first change with any of its new lines, now `first` to `last`, or of the original lines it had. */
export function leftOf({ startState, state }: Transaction, { lineBefore, before }: Change, first: number, last: number): Change | undefined {
  // In another original, the same lines may have other numbers.
  const isSameOriginal = startState.facet(original) === state.facet(original)
  return state
    .field(changes)
    .find(
      (change) =>
        (change.line <= last && first < change.line + change.count) ||
        (isSameOriginal && change.lineBefore < lineBefore + before.length && lineBefore < change.lineBefore + change.before.length),
    )
}

/** Puts the original lines back in place of a change. */
export function revert(state: EditorState, { line, count, before }: Change): ChangeSet {
  const { doc } = state
  const text = before.join('\n')
  // At the end of the file, a blank line is only there if it has a newline of its own.
  const lastLeft = before.length > 0 ? before.at(-1) : line > 1 ? doc.line(line - 1).text : null
  const ending = lastLeft === '' ? '\n' : ''
  const hasLineAfter = line + count <= doc.lines
  const from = line <= doc.lines ? doc.line(line).from : doc.length
  const to = hasLineAfter ? doc.line(line + count).from : doc.length
  let undone: ChangeSet
  if (hasLineAfter) undone = state.changes({ from, to, insert: before.length > 0 ? `${text}\n` : '' })
  else if (before.length === 0) undone = state.changes({ from: Math.max(0, from - 1), to, insert: ending })
  else undone = state.changes({ from, to, insert: `${line > doc.lines ? '\n' : ''}${text}${ending}` })

  // With nothing else changed, the file should be the original again, to its last newline.
  const whole = state.facet(original)
  const result = undone.apply(doc)
  if (whole === null || state.field(changes).length > 1 || result.length === whole.length) return undone
  const end = result.length
  return undone.compose(ChangeSet.of(end < whole.length ? { from: end, insert: '\n' } : { from: end - 1, to: end }, end))
}
