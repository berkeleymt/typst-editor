/** Several cursors at once: picking matches, and what the vim extension gets wrong with more than one. */
import { SearchCursor } from '@codemirror/search'
import { CharCategory, EditorSelection, type EditorState, findClusterBreak, type SelectionRange } from '@codemirror/state'
import { type Command, EditorView, type KeyBinding, type ViewUpdate } from '@codemirror/view'
import { CodeMirror, Vim } from '@replit/codemirror-vim'
import { ySyncAnnotation } from 'y-codemirror.next'

import { isOnlyRedrawn } from './multibuffer'

/** The word at `pos`, or the punctuation there if there is no word, as in Zed. */
function wordOrPunctuationAt(state: EditorState, pos: number): SelectionRange | null {
  const word = state.wordAt(pos)
  if (word) return word
  const { from, text } = state.doc.lineAt(pos)
  const category = state.charCategorizer(pos)
  const reach = (forward: boolean) => {
    let at = pos - from
    for (;;) {
      const next = findClusterBreak(text, at, forward)
      if (next === at || category(text.slice(Math.min(at, next), Math.max(at, next))) !== CharCategory.Other) return from + at
      at = next
    }
  }
  const [start, end] = [reach(false), reach(true)]
  return start === end ? null : EditorSelection.range(start, end)
}

/** Selects what is at each cursor that has nothing selected. */
function selectAtCursors(view: EditorView) {
  const { state } = view
  const { ranges, mainIndex } = state.selection
  const selection = EditorSelection.create(ranges.map((range) => (range.empty ? (wordOrPunctuationAt(state, range.head) ?? range) : range)), mainIndex)
  if (selection.eq(state.selection)) return false
  view.dispatch({ selection, userEvent: 'select' })
  return true
}

/** For `selectNextOccurrence` to follow, which knows only words. */
const selectPunctuation: Command = (view) => view.state.selection.ranges.some((range) => range.empty) && selectAtCursors(view)

/** Selects everything that matches the selection, or the word at the cursor. Whole words only, if it is one. */
const selectAllMatches: Command = (view) => {
  if (view.state.selection.main.empty) selectAtCursors(view)
  const { state } = view
  const { main } = state.selection
  if (main.empty) return false
  const isWord = ({ from, to }: { from: number; to: number }) => {
    const word = state.wordAt(from)
    return word?.from === from && word.to === to
  }
  const wholeWords = isWord(main)
  const ranges: SelectionRange[] = []
  let mainIndex = 0
  for (const { from, to } of new SearchCursor(state.doc, state.sliceDoc(main.from, main.to))) {
    if (wholeWords && !isWord({ from, to })) continue
    if (from <= main.from) mainIndex = ranges.length
    ranges.push(EditorSelection.range(from, to))
  }
  if (!ranges.length) return false
  view.dispatch({ selection: EditorSelection.create(ranges, mainIndex), userEvent: 'select.search.matches' })
  return true
}

/** Goes before `searchKeymap`, for what it leaves out. */
export const matchKeymap: KeyBinding[] = [
  { key: 'Mod-d', run: selectPunctuation },
  { key: 'Mod-Shift-l', run: selectAllMatches },
]

const { on, onChange, forEachSelection } = CodeMirror.prototype

// Vim runs a command once per cursor, so `i` listened for typing once per cursor and `.` repeated it that many times.
CodeMirror.prototype.on = function (type, listener) {
  if (!this._handlers[type]?.includes(listener)) on.call(this, type, listener)
}

// Vim takes every change in insert mode as typed, so `.` repeated what colleagues had typed meanwhile too.
CodeMirror.prototype.onChange = function (update: ViewUpdate) {
  onChange.call(this, update)
  if (this.curOp && update.transactions.some((transaction) => transaction.annotation(ySyncAnnotation) || isOnlyRedrawn(transaction))) {
    this.curOp.change = this.curOp.lastChange = undefined
  }
}

/** Set by a command that is run for every cursor but has already placed them all. */
const placed = new WeakMap<CodeMirror, EditorSelection>()
const running = new WeakMap<CodeMirror, { index: number }>()
const ended = new WeakMap<CodeMirror, () => void>()

/** The command that vim is running for every cursor, the same object for all of them. */
export const commandOf = (cm: CodeMirror): object | undefined => running.get(cm)

/** Calls `end` when a vim command is over for every cursor, unless it leads to typing. */
export function onceCommandEnds(cm: CodeMirror, end: () => void) {
  if (running.has(cm)) ended.set(cm, end)
  else if (!cm.state.vim?.insertMode) end()
}

/**
 * Runs `command` once even if vim is going through several cursors.
 * It returns where all of them go, or nothing to leave them where they are.
 */
export function onceForAllCursors(cm: CodeMirror, command: () => EditorSelection | undefined) {
  const index = running.get(cm)?.index
  if (index === undefined) return void command()
  if (index > 0) return
  const selection = command()
  if (selection) placed.set(cm, selection)
  else if (cm.virtualSelection) placed.set(cm, EditorSelection.create(cm.virtualSelection.ranges, cm.virtualSelection.mainIndex))
}

CodeMirror.prototype.forEachSelection = function (command) {
  // The rest of the cursors use copies of this.
  const { vim } = this.state
  const run = { index: -1 }
  try {
    forEachSelection.call(this, () => {
      run.index++
      running.set(this, run)
      command()
    })
  } finally {
    running.delete(this)
  }
  const { selection } = this.cm6.state
  // Cursors that end up in the same place become one, or it would type everything twice.
  const next = placed.get(this) ?? EditorSelection.create(selection.ranges, selection.mainIndex)
  placed.delete(this)
  if (!next.eq(selection)) this.cm6.dispatch({ selection: next })
  if (!vim?.insertMode) ended.get(this)?.()
  ended.delete(this)
}

type Point = { line: number; ch: number }
type VimState = { visualMode?: boolean; visualLine?: boolean; visualBlock?: boolean; sel: { anchor: Point; head: Point } }
type Actions = { enterInsertMode: (cm: CodeMirror, args: object, vim: VimState) => void }

// The extension's own `I` goes to the start of the line, so cursors on one line became one.
Vim.defineAction('insertBeforeSelection', function (this: Actions, cm: CodeMirror, args: object, vim: VimState) {
  // `.` repeats it at the cursor.
  if (!vim.visualMode) return this.enterInsertMode(cm, args, vim)
  if (vim.visualLine || vim.visualBlock) return this.enterInsertMode(cm, { ...args, insertAt: 'startOfSelectedArea' }, vim)
  const { anchor, head } = vim.sel
  const isForward = anchor.line < head.line || (anchor.line === head.line && anchor.ch <= head.ch)
  this.enterInsertMode(cm, { ...args, head: isForward ? anchor : head }, vim)
})
Vim.mapCommand('I', 'action', 'insertBeforeSelection', {}, { context: 'visual', isEdit: true })
