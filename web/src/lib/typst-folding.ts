import { foldAll, foldCode, foldedRanges, foldEffect, foldService, syntaxTree, toggleFold, unfoldAll, unfoldCode, unfoldEffect } from '@codemirror/language'
import { EditorState, type Extension, type Line, type StateEffect } from '@codemirror/state'
import { type CodeMirror, Vim } from '@replit/codemirror-vim'
import { ySyncAnnotation } from 'y-codemirror.next'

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

/** Folds a section: everything under a heading, up to the next one that isn't inside it. */
const sections = foldService.of((state, from) => {
  const heading = state.doc.lineAt(from)
  const level = headingLevel(state, heading)
  if (level === null) return null
  let end = heading.to
  for (let n = heading.number + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    const next = headingLevel(state, line)
    if (next !== null && next <= level) break
    // Blank lines before the next section stay, so the headings keep their distance.
    if (line.text.trim() !== '') end = line.to
  }
  return end > heading.to ? { from: heading.to, to: end } : null
})

/** Keeps what someone else types at the end of a folded section in the fold, instead of beside its heading. */
const growing = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || !tr.annotation(ySyncAnnotation)) return null
  const effects: StateEffect<unknown>[] = []
  foldedRanges(tr.startState).between(0, tr.startState.doc.length, (start, end) => {
    const from = tr.changes.mapPos(start, 1)
    const to = tr.changes.mapPos(end, -1)
    const grown = tr.changes.mapPos(end, 1)
    if (from < to && to < grown) effects.push(unfoldEffect.of({ from, to }), foldEffect.of({ from, to: grown }))
  })
  return effects.length > 0 ? { effects } : null
})

export const typstFolding: Extension = [sections, growing]

// Vim's fold keys, which the vim extension leaves out.
for (const [keys, command] of Object.entries({ za: toggleFold, zc: foldCode, zo: unfoldCode, zM: foldAll, zR: unfoldAll })) {
  Vim.defineAction(keys, (cm: CodeMirror) => void command(cm.cm6))
  Vim.mapCommand(keys, 'action', keys, {}, { context: 'normal' })
}
