import { foldAll, foldedRanges, foldEffect, foldService, syntaxTree, unfoldAll, unfoldCode, unfoldEffect } from '@codemirror/language'
import { EditorState, Facet, type Extension, type Line, type StateEffect } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { type CodeMirror, Vim } from '@replit/codemirror-vim'

import { isOnlyRedrawn } from './redrawn'

/** The file at a place, in an editor that shows several: where it ends there, its syntax, and where a place is in its text, null if it isn't. */
export type FileAt = { end: number; tree: ReturnType<typeof syntaxTree>; offsetOf: (pos: number) => number | null }
type FindFile = (state: EditorState, at: number) => FileAt | null

const wholeText = (state: EditorState): FileAt => ({ end: state.doc.length, tree: syntaxTree(state), offsetOf: (pos) => pos })

/** Says null for a file that has no headings. An editor that says nothing shows one file, which is all of its text. */
export const fileAt = Facet.define<FindFile, FindFile>({ combine: ([find = wholeText]) => find })

/** How deep a heading the line is, 1 for `=`, and where its file ends; null if it is not a heading. */
function headingAt(state: EditorState, line: Line): { level: number; fileEnd: number } | null {
  const found = /^(\s*)(=+)\s/.exec(line.text)
  const file = found && state.facet(fileAt)(state, line.from)
  if (!found || !file) return null
  const at = file.offsetOf(line.from + found[1].length)
  // Raw text and comments can have lines that only look like one. Far down a long file, that isn't known yet.
  if (at === null || (at < file.tree.length && file.tree.resolveInner(at, 1).name !== 'heading')) return null
  return { level: found[2].length, fileEnd: file.end }
}

/** Opens and closes whole files in an editor that shows several, where a file is a fold around all of its sections. */
export type FileFolds = {
  /** Opens the closed file the cursor is on; false if it isn't on one. */
  open: (view: EditorView) => boolean
  /** Closes the file the cursor is in; false if there is none that is open. */
  close: (view: EditorView) => boolean
  openAll: (view: EditorView) => void
  closeAll: (view: EditorView) => void
  /** Shows the file the cursor is in by itself. */
  show: (view: EditorView) => void
}
/** An editor of one file has no files to fold, so closing everything closes its sections. */
const oneFile: FileFolds = { open: () => false, close: () => false, openAll: () => {}, closeAll: foldAll, show: () => {} }
export const fileFolds = Facet.define<FileFolds, FileFolds>({ combine: ([folds = oneFile]) => folds })

/** Where the section under a heading ends: before the next heading that isn't inside it. Null if the line is no heading. */
function sectionEnd(state: EditorState, heading: Line): number | null {
  const found = headingAt(state, heading)
  if (!found) return null
  for (let n = heading.number + 1; n <= state.doc.lineAt(found.fileEnd).number; n++) {
    const line = state.doc.line(n)
    const next = headingAt(state, line)
    if (next && next.level <= found.level) return line.from - 1
  }
  return found.fileEnd
}

/** What folding a heading hides. Blank lines before the next section stay, so the headings keep their distance. */
function sectionUnder(state: EditorState, heading: Line) {
  const end = sectionEnd(state, heading)
  if (end === null) return null
  let last = state.doc.lineAt(end)
  // Stops at the heading at the latest, which isn't blank.
  while (last.text.trim() === '') last = state.doc.line(last.number - 1)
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
  if (!tr.docChanged || !isOnlyRedrawn(tr)) return null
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

const filesOf = ({ state }: EditorView) => state.facet(fileFolds)
const open = (view: EditorView) => filesOf(view).open(view) || unfoldCode(view)
const close = (view: EditorView) => foldAround(view) || filesOf(view).close(view)

const show = (view: EditorView) => filesOf(view).show(view)

const commands = {
  za: (view: EditorView) => open(view) || close(view),
  zc: close,
  zo: open,
  zM: (view: EditorView) => filesOf(view).closeAll(view),
  zR: (view: EditorView) => {
    filesOf(view).openAll(view)
    unfoldAll(view)
  },
  gf: show,
  // As in Zed.
  'g<Space>': show,
}

// Vim's keys for folds and files, which the vim extension leaves out.
for (const [keys, command] of Object.entries(commands)) {
  Vim.defineAction(keys, (cm: CodeMirror) => void command(cm.cm6))
  Vim.mapCommand(keys, 'action', keys, {}, { context: 'normal' })
}
