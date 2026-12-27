import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, deleteCharBackward, selectLine } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, foldKeymap, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { gotoLine, highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightSpecialChars,
  keymap,
  rectangularSelection,
} from '@codemirror/view'

import { matchKeymap } from './cursors'

/** Whether a character at `pos` is escaped, by an odd number of backslashes before it. */
const isEscaped = (state: EditorState, pos: number) =>
  /\\*$/.exec(state.sliceDoc(state.doc.lineAt(pos).from, pos))![0].length % 2 === 1

/** Types an escaped character as it is, before closeBrackets can pair it: `\$` is a dollar sign, not the start of math. */
const plainEscapes = EditorView.inputHandler.of((view, from, to, text, insert) => {
  const { state } = view
  if (from !== to || state.selection.ranges.length > 1 || !/^[$"()[\]{}]$/.test(text) || !isEscaped(state, from)) return false
  view.dispatch(insert())
  return true
})

/** Deletes an escaped bracket alone, before closeBrackets takes the closing one of the brackets around it too. */
const deleteEscaped = (view: EditorView) => {
  const { ranges, main } = view.state.selection
  return ranges.length === 1 && main.empty && main.head > 0 && isEscaped(view.state, main.head - 1) && deleteCharBackward(view)
}

/** CodeMirror's keys, with selecting a line where Zed and VS Code have it. Going to a line is a command of the workspace. */
export const defaultKeys = [{ key: 'Mod-l', run: selectLine }, ...defaultKeymap.filter(({ run }) => run !== selectLine)]
const searchKeys = searchKeymap.filter(({ run }) => run !== gotoLine)

/** Goes before `closeBrackets` and its keys. */
const escapes: Extension = [plainEscapes, keymap.of([{ key: 'Backspace', run: deleteEscaped }])]

/**
 * On focus, CodeMirror scrolls from the top back to the last place it heard
 * of. The browser tells about scrolling a frame late, so a press right after
 * scrolling to the top moved the text under the mouse, and selected up to there.
 */
const pressWhereScrolled = EditorView.domEventObservers({ mousedown: (_, view) => void view.scrollDOM.dispatchEvent(new Event('scroll')) })

/** CodeMirror's basicSetup without what is beside the text, and without its undo history, which counts other people's edits as yours. See `sharedUndo`. */
export const editorSetup: Extension = [
  highlightSpecialChars(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  escapes,
  closeBrackets(),
  autocompletion(),
  rectangularSelection(),
  crosshairCursor(),
  pressWhereScrolled,
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([...closeBracketsKeymap, ...defaultKeys, ...matchKeymap, ...searchKeys, ...foldKeymap, ...completionKeymap]),
]
