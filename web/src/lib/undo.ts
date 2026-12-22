import { EditorSelection, type EditorState, Facet, findClusterBreak, type Extension } from '@codemirror/state'
import { type EditorView, keymap, ViewPlugin } from '@codemirror/view'
import { CodeMirror, getCM } from '@replit/codemirror-vim'
import * as Y from 'yjs'

import { onceCommandEnds, onceForAllCursors } from './cursors'

const undoManager = Facet.define<Y.UndoManager, Y.UndoManager | undefined>({ combine: (all) => all[0] })

const managers = new WeakMap<Y.Text, Y.UndoManager>()

/** Undoes only this person's edits to `text`. One per text, so undo still works after leaving the file and coming back. */
export function undoManagerFor(text: Y.Text) {
  let manager = managers.get(text)
  if (!manager) managers.set(text, (manager = new Y.UndoManager(text)))
  return manager
}

/** Where several cursors were, in terms that hold while others edit. */
type Cursors = { ranges: { anchor: Y.RelativePosition; head: Y.RelativePosition }[]; mainIndex: number }

function cursorsIn(text: Y.Text, { ranges, mainIndex }: EditorSelection): Cursors | undefined {
  // The binding to Yjs puts a single one back itself.
  if (ranges.length === 1) return
  const at = (pos: number) => Y.createRelativePositionFromTypeIndex(text, pos)
  return { ranges: ranges.map(({ anchor, head }) => ({ anchor: at(anchor), head: at(head) })), mainIndex }
}

function selectionFrom(text: Y.Text, { ranges, mainIndex }: Cursors): EditorSelection {
  const at = (pos: Y.RelativePosition) => Y.createAbsolutePositionFromRelativePosition(pos, text.doc!)?.index ?? 0
  return EditorSelection.create(ranges.map(({ anchor, head }) => EditorSelection.range(at(anchor), at(head))), mainIndex)
}

/** Where vim's commands leave cursors: on a character, with nothing selected. */
function onCharacters({ doc }: EditorState, { ranges, mainIndex }: EditorSelection): EditorSelection {
  return EditorSelection.create(
    ranges.map(({ from: pos }) => {
      const { from, to, text } = doc.lineAt(pos)
      return EditorSelection.cursor(pos === to ? from + findClusterBreak(text, pos - from, false) : pos)
    }),
    mainIndex,
  )
}

/** Remembers with each undo step where several cursors were before it. */
const cursorSteps = (text: Y.Text) =>
  ViewPlugin.define((view) => {
    const manager = undoManagerFor(text)
    let before: Cursors | undefined
    const added = ({ stackItem }: { stackItem: { meta: Map<unknown, unknown> } }) => {
      // More typing in the same step doesn't move where it began.
      if (!stackItem.meta.has(cursorSteps)) stackItem.meta.set(cursorSteps, before)
    }
    const remember = () => (before = cursorsIn(text, getCM(view)?.virtualSelection ?? view.state.selection))
    remembering.set(view, remember)
    manager.on('stack-item-added', added)
    return {
      // Before the change reaches `text`, as this comes before the binding to Yjs.
      update({ docChanged, startState }) {
        if (text.length !== startState.doc.length) return
        // Vim goes through several cursors by selecting each alone, which isn't where they were.
        const isOneOfMany = startState.selection.ranges.length === 1 && getCM(view)?.virtualSelection
        if (docChanged ? !isOneOfMany : startState.selection.ranges.length > 1) before = cursorsIn(text, startState.selection)
      },
      destroy: () => manager.off('stack-item-added', added),
    }
  })
const remembering = new WeakMap<EditorView, () => void>()

/** Undoes or redoes one step. Returns where several cursors were put, if they were. */
function step(view: EditorView, direction: 'undo' | 'redo') {
  const manager = view.state.facet(undoManager)
  if (!manager) return
  remembering.get(view)?.()
  const cursors = manager[direction]()?.meta.get(cursorSteps) as Cursors | undefined
  if (!cursors) return
  const vim = getCM(view)?.state.vim
  const restored = selectionFrom(manager.scope[0] as Y.Text, cursors)
  const selection = vim && !vim.insertMode ? onCharacters(view.state, restored) : restored
  view.dispatch({ selection, scrollIntoView: true })
  return selection
}

const stepKey = (direction: 'undo' | 'redo') => (view: EditorView) => {
  step(view, direction)
  // Handled even with nothing left to undo, so the key doesn't fall through to the browser.
  return true
}

/** Makes each vim command, and each visit to insert mode, its own undo step. */
const vimSteps = ViewPlugin.define((view) => {
  let vim = getCM(view)
  const endStep = () => {
    // `cw` and what is typed after it belong together.
    const end = () => view.state.facet(undoManager)?.stopCapturing()
    if (vim) onceCommandEnds(vim, end)
    else end()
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
  cursorSteps(text),
  vimSteps,
  keymap.of([
    { key: 'Mod-z', run: stepKey('undo'), preventDefault: true },
    { key: 'Mod-y', mac: 'Mod-Shift-z', run: stepKey('redo'), preventDefault: true },
    { key: 'Mod-Shift-z', run: stepKey('redo'), preventDefault: true },
  ]),
]

// Vim's `u` and Ctrl+R call these, which otherwise reach for CodeMirror's history.
const { undo, redo } = CodeMirror.commands
CodeMirror.commands.undo = (cm) => (cm.cm6.state.facet(undoManager) ? onceForAllCursors(cm, () => step(cm.cm6, 'undo')) : undo(cm))
CodeMirror.commands.redo = (cm) => (cm.cm6.state.facet(undoManager) ? onceForAllCursors(cm, () => step(cm.cm6, 'redo')) : redo(cm))
