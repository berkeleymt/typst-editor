import { foldAll, foldedRanges, foldEffect, foldService, syntaxTree, unfoldAll, unfoldCode, unfoldEffect } from '@codemirror/language'
import { EditorState, Facet, type Extension, type Line, type StateEffect } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { type CodeMirror, Vim } from '@replit/codemirror-vim'
import { ySyncAnnotation } from 'y-codemirror.next'

import { isOnlyRedrawn } from './redrawn'

/** How deep a heading the line is, 1 for `=`; null if it is not a heading. */
function headingLevel(state: EditorState, line: Line): number | null {
  const found = /^(\s*)(=+)\s/.exec(line.text)
  if (!found) return null
  const at = line.from + found[1].length
  const tree = syntaxTree(state)
  // Raw text and comments can have lines that only look like one. Far down a long file, that isn't known yet.
  if (at < tree.length && tree.resolveInner(at, 1).name !== 'heading') return null
  return found[2].length
}

/** Where the file at a place ends, in an editor that shows several. Null if it has no headings. */
export const fileEnd = Facet.define<(state: EditorState, at: number) => number | null, ((state: EditorState, at: number) => number | null) | undefined>({ combine: ([end]) => end })

/** Where the section under a heading ends: before the next heading that isn't inside it. Null if the line is no heading. */
function sectionEnd(state: EditorState, heading: Line): number | null {
  const level = headingLevel(state, heading)
  if (level === null) return null
  const endAt = state.facet(fileEnd)
  const end = endAt ? endAt(state, heading.from) : state.doc.length
  if (end === null) return null
  for (let n = heading.number + 1; n <= state.doc.lineAt(end).number; n++) {
    const line = state.doc.line(n)
    const next = headingLevel(state, line)
    if (next !== null && next <= level) return line.from - 1
  }
  return end
}

/** What folding a heading hides. Blank lines before the next section stay, so the headings keep their distance. */
function sectionUnder(state: EditorState, heading: Line) {
  const end = sectionEnd(state, heading)
  if (end === null) return null
  let last = state.doc.lineAt(end)
  while (last.number > heading.number && last.text.trim() === '') last = state.doc.line(last.number - 1)
  return last.number > heading.number ? { from: heading.to, to: last.to } : null
}

const sections = foldService.of((state, from) => sectionUnder(state, state.doc.lineAt(from)))

/** The fold of the section under the heading at `at`, up to `to` at most. Null if there is no heading. */
export function foldOfSection(state: EditorState, at: number, to: number) {
  const heading = state.doc.lineAt(at)
  const limit = sectionEnd(state, heading)
  return limit === null ? null : { from: heading.to, to: Math.min(limit, to) }
}

/**
 * Keeps a fold on its section when someone else types at its edges: what they add to the section is
 * hidden, and a new section after it is not.
 */
const following = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || !(tr.annotation(ySyncAnnotation) || isOnlyRedrawn(tr))) return null
  const effects: StateEffect<unknown>[] = []
  foldedRanges(tr.startState).between(0, tr.startState.doc.length, (start, end) => {
    const from = tr.changes.mapPos(start, 1)
    const to = tr.changes.mapPos(end, -1)
    if (from >= to) return
    // Growing over a cursor right after the fold would hide it.
    const isCursorAtEnd = tr.startState.selection.ranges.some((range) => range.head === end)
    const next = foldOfSection(tr.state, tr.changes.mapPos(start, -1), isCursorAtEnd ? to : tr.changes.mapPos(end, 1))
    if (!next || (next.from === from && next.to === to)) return
    effects.push(unfoldEffect.of({ from, to }))
    if (next.from < next.to) effects.push(foldEffect.of(next))
  })
  return effects.length > 0 ? { effects } : null
})

export const typstFolding: Extension = [sections, following]

function isFolded(state: EditorState, { from, to }: { from: number; to: number }) {
  let isFound = false
  foldedRanges(state).between(from, to, (start) => void (isFound ||= start === from))
  return isFound
}

/** Folds the innermost open section the cursor is in, and moves the cursor to its heading. */
function foldAround(view: EditorView): boolean {
  const { state } = view
  const at = state.doc.lineAt(state.selection.main.head)
  for (let n = at.number; n >= 1; n--) {
    const heading = state.doc.line(n)
    const section = sectionUnder(state, heading)
    if (!section || isFolded(state, section) || sectionEnd(state, heading)! < at.from) continue
    view.dispatch({ effects: foldEffect.of(section), selection: n === at.number ? undefined : { anchor: heading.from } })
    return true
  }
  return false
}

const toggleAround = (view: EditorView) => unfoldCode(view) || foldAround(view)

// Vim's fold keys, which the vim extension leaves out.
for (const [keys, command] of Object.entries({ za: toggleAround, zc: foldAround, zo: unfoldCode, zM: foldAll, zR: unfoldAll })) {
  Vim.defineAction(keys, (cm: CodeMirror) => void command(cm.cm6))
  Vim.mapCommand(keys, 'action', keys, {}, { context: 'normal' })
}
