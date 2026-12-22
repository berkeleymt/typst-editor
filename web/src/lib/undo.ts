import { Facet, type Extension } from '@codemirror/state'
import { type EditorView, keymap, ViewPlugin } from '@codemirror/view'
import { CodeMirror, getCM } from '@replit/codemirror-vim'
import * as Y from 'yjs'

type Undo = { undo(): unknown; redo(): unknown; stopCapturing(): void }
const undoManager = Facet.define<Undo, Undo | undefined>({ combine: (all) => all[0] })

const managers = new WeakMap<Y.Text, Y.UndoManager>()

/** Counts the edits, so that undo can go back through several files in the order they were made. */
let edits = 0
let grouped: Y.Text[] | null = null
const EDIT = 'edit'
/** The texts changed in the same step, which are undone together even if some aren't shown any more. */
const TEXTS = 'texts'
const editOf = (stack: Y.UndoManager['undoStack']) => (stack.at(-1)?.meta.get(EDIT) as number | undefined) ?? 0

/** Makes everything `change` does, in any number of files, one step. */
function asOneEdit(texts: Y.Text[], change: () => void) {
  edits++
  grouped = texts
  try {
    change()
  } finally {
    grouped = null
  }
}

/** Undoes only this person's edits to `text`. One per text, so undo still works after leaving the file and coming back. */
export function undoManagerFor(text: Y.Text) {
  let manager = managers.get(text)
  if (!manager) {
    managers.set(text, (manager = new Y.UndoManager(text)))
    const stamp = ({ stackItem }: { stackItem: Y.UndoManager['undoStack'][number] }) => {
      stackItem.meta.set(EDIT, grouped ? edits : ++edits)
      stackItem.meta.set(TEXTS, grouped ?? [text])
    }
    manager.on('stack-item-added', stamp)
    manager.on('stack-item-updated', stamp)
  }
  return manager
}

/** Undo that goes through several texts, the last edit first. */
export class UndoAcross {
  private readonly texts: () => Y.Text[]
  constructor(texts: () => Y.Text[]) {
    this.texts = texts
  }

  private step(direction: 'undo' | 'redo') {
    const stackOf = (text: Y.Text) => undoManagerFor(text)[direction === 'undo' ? 'undoStack' : 'redoStack']
    const last = (text: Y.Text) => editOf(stackOf(text))
    const [newest] = this.texts().toSorted((a, b) => last(b) - last(a))
    if (!newest || last(newest) === 0) return
    const together = (stackOf(newest).at(-1)!.meta.get(TEXTS) as Y.Text[]).filter((text) => last(text) === last(newest))
    asOneEdit(together, () => together.forEach((text) => undoManagerFor(text)[direction]()))
  }
  undo() {
    this.step('undo')
  }
  redo() {
    this.step('redo')
  }
  stopCapturing() {
    for (const text of this.texts()) undoManagerFor(text).stopCapturing()
  }

  /** Edits these texts as one step. */
  edit(changed: Y.Text[], change: () => void) {
    // A manager only knows of edits made after it was.
    changed.forEach(undoManagerFor)
    if (changed.length > 1) this.stopCapturing()
    asOneEdit(changed, change)
    if (changed.length > 1) this.stopCapturing()
    for (const text of this.texts()) {
      if (changed.includes(text)) continue
      // As in one text, there is nothing to redo after a new edit. The next edit there is a new step, as this one comes before it.
      undoManagerFor(text).clear(false, true)
      undoManagerFor(text).stopCapturing()
    }
  }
}

function step(view: EditorView, direction: 'undo' | 'redo') {
  view.state.facet(undoManager)?.[direction]()
  // Handled even with nothing left to undo, so the key doesn't fall through to the browser.
  return true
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
export const sharedUndo = (undo: Undo): Extension => [
  undoManager.of(undo),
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
