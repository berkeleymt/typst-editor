import { Facet, type Extension } from '@codemirror/state'
import { type EditorView, keymap, ViewPlugin } from '@codemirror/view'
import { CodeMirror, getCM } from '@replit/codemirror-vim'
import * as Y from 'yjs'

const undoManager = Facet.define<Y.UndoManager, Y.UndoManager | undefined>({ combine: (all) => all[0] })

const managers = new WeakMap<Y.Text, Y.UndoManager>()

/** Undoes only this person's edits to `text`. One per text, so undo still works after leaving the file and coming back. */
export function undoManagerFor(text: Y.Text) {
  let manager = managers.get(text)
  if (!manager) managers.set(text, (manager = new Y.UndoManager(text)))
  return manager
}

function step(view: EditorView, direction: 'undo' | 'redo') {
  view.state.facet(undoManager)?.[direction]()
  // Handled even with nothing left to undo, so the key doesn't fall through to the browser.
  return true
}

/** Makes one edit undoable by itself, apart from what was typed just before and after it. */
export function asOwnStep(view: EditorView, edit: () => void) {
  view.state.facet(undoManager)?.stopCapturing()
  edit()
  view.state.facet(undoManager)?.stopCapturing()
}

/** Makes each vim command, and each visit to insert mode, its own undo step. */
const vimSteps = ViewPlugin.define((view) => {
  let vim = getCM(view)
  const endStep = () => {
    // `cw` and what is typed after it belong together.
    if (!vim?.state.vim?.insertMode) view.state.facet(undoManager)?.stopCapturing()
  }
  vim?.on('vim-command-done', endStep)
  return {
    update() {
      if (getCM(view) === vim) return
      vim = getCM(view)
      vim?.on('vim-command-done', endStep)
      endStep()
    },
  }
})

/** Use without CodeMirror's own history, which would undo other people's edits too. */
export const sharedUndo = (text: Y.Text): Extension => [
  undoManager.of(undoManagerFor(text)),
  vimSteps,
  keymap.of([
    { key: 'Mod-z', run: (view) => step(view, 'undo'), preventDefault: true },
    { key: 'Mod-y', mac: 'Mod-Shift-z', run: (view) => step(view, 'redo'), preventDefault: true },
    { key: 'Mod-Shift-z', run: (view) => step(view, 'redo'), preventDefault: true },
  ]),
]

// Vim's `u` and Ctrl+R call these, which otherwise reach for CodeMirror's history.
const { undo, redo } = CodeMirror.commands
CodeMirror.commands.undo = (cm) => (cm.cm6.state.facet(undoManager) ? step(cm.cm6, 'undo') : undo(cm))
CodeMirror.commands.redo = (cm) => (cm.cm6.state.facet(undoManager) ? step(cm.cm6, 'redo') : redo(cm))
