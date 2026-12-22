import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { nextDiagnostic } from '@codemirror/lint'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'

/** Types an escaped character as it is, before closeBrackets can pair it: `\$` is a dollar sign, not the start of math. */
const plainEscapes = EditorView.inputHandler.of((view, from, to, text, insert) => {
  const { state } = view
  if (from !== to || state.selection.ranges.length > 1 || !/^[$"()[\]{}]$/.test(text)) return false
  const before = state.sliceDoc(state.doc.lineAt(from).from, from)
  if (/\\*$/.exec(before)![0].length % 2 === 0) return false
  view.dispatch(insert())
  return true
})

/** CodeMirror's basicSetup without its undo history, which counts other people's edits as yours. See `sharedUndo`. */
export const editorSetup: Extension = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  plainEscapes,
  closeBrackets(),
  autocompletion(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...foldKeymap, ...completionKeymap, { key: 'F8', run: nextDiagnostic }]),
]
