import { EditorSelection, type EditorState, Facet, findClusterBreak, type Extension } from '@codemirror/state'
import { EditorView, keymap, ViewPlugin } from '@codemirror/view'
import { CodeMirror, getCM } from '@replit/codemirror-vim'
import * as Y from 'yjs'

import { onceCommandEnds, onceForAllCursors } from './cursors'

type Item = { meta: Map<unknown, unknown> }
type Undo = { undo(): unknown; redo(): unknown; stopCapturing(): void; captureTimeout: number }
const undoManager = Facet.define<Undo, Undo | undefined>({ combine: (all) => all[0] })

/** Edits less than this many milliseconds apart are one step. */
const PAUSE = 500

const managers = new WeakMap<Y.Text, Y.UndoManager>()

/** Counts the edits, so that undo can go back through several files in the order they were made. */
let edits = 0
let grouped: { texts: Y.Text[]; added: (item: Item) => void } | null = null
const EDIT = 'edit'
/** The texts changed in the same step, which are undone together even if some aren't shown any more. */
const TEXTS = 'texts'
const editOf = (stack: Y.UndoManager['undoStack']) => (stack.at(-1)?.meta.get(EDIT) as number | undefined) ?? 0

/** Makes everything `change` does part of the last edit, which is in these texts. */
function asOneEdit(texts: Y.Text[], added: (item: Item) => void, change: () => void) {
  grouped = { texts, added }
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
    managers.set(text, (manager = new Y.UndoManager(text, { captureTimeout: PAUSE })))
    const stamp = ({ stackItem }: { stackItem: Y.UndoManager['undoStack'][number] }) => {
      stackItem.meta.set(EDIT, grouped ? edits : ++edits)
      stackItem.meta.set(TEXTS, grouped?.texts ?? [text])
    }
    manager.on('stack-item-added', (event: { stackItem: Y.UndoManager['undoStack'][number] }) => {
      stamp(event)
      grouped?.added(event.stackItem)
    })
    manager.on('stack-item-updated', stamp)
  }
  return manager
}

/** Undo that goes through several texts, the last edit first. */
export class UndoAcross {
  private readonly texts: () => Y.Text[]
  /** The texts of the last edit, and the command it was part of. */
  private last: { texts: Y.Text[]; command?: object } = { texts: [] }
  private timeout = PAUSE
  /** Is told of each new step. */
  added: (item: Item) => void = () => {}
  constructor(texts: () => Y.Text[]) {
    this.texts = texts
  }

  private step(direction: 'undo' | 'redo') {
    const stackOf = (text: Y.Text) => undoManagerFor(text)[direction === 'undo' ? 'undoStack' : 'redoStack']
    const last = (text: Y.Text) => editOf(stackOf(text))
    const [newest] = this.texts().toSorted((a, b) => last(b) - last(a))
    if (!newest || last(newest) === 0) return
    const together = (stackOf(newest).at(-1)!.meta.get(TEXTS) as Y.Text[]).filter((text) => last(text) === last(newest))
    edits++
    const undone: (Item | null)[] = []
    asOneEdit(together, this.added, () => together.forEach((text) => undone.push(undoManagerFor(text)[direction]())))
    return undone[0]
  }
  undo() {
    return this.step('undo')
  }
  redo() {
    return this.step('redo')
  }
  stopCapturing() {
    for (const text of this.texts()) undoManagerFor(text).stopCapturing()
  }
  get captureTimeout() {
    return this.timeout
  }
  set captureTimeout(timeout) {
    this.timeout = timeout
    for (const text of this.texts()) undoManagerFor(text).captureTimeout = timeout
  }

  /** Edits these texts as one step, together with the other edits of the same `command`. */
  edit(changed: Y.Text[], change: () => void, command?: object) {
    // A manager only knows of edits made after it was.
    for (const text of changed) undoManagerFor(text).captureTimeout = this.timeout
    if (!command || command !== this.last.command) {
      const { texts } = this.last
      const isSameVisit = this.timeout === Infinity && changed.length === texts.length && changed.every((text) => texts.includes(text))
      if (!isSameVisit && (changed.length > 1 || texts.length > 1)) this.stopCapturing()
      this.last = { texts: [], command }
      edits++
    }
    const { texts } = this.last
    texts.push(...changed.filter((text) => !texts.includes(text)))
    asOneEdit(texts, this.added, change)
    for (const text of this.texts()) {
      if (texts.includes(text)) continue
      // As in one text, there is nothing to redo after a new edit. The next edit there is a new step, as this one comes before it.
      undoManagerFor(text).clear(false, true)
      undoManagerFor(text).stopCapturing()
    }
  }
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

/** How an editor writes down where its cursors are, and finds them again. */
type Keeper<T> = {
  save: (state: EditorState, selection: EditorSelection) => T
  find: (state: EditorState, saved: T) => EditorSelection | null
}

/** Under this in an undo step. */
const CURSORS = 'cursors'

/** Remembers with each undo step what was selected before it, or where several cursors were. */
export function cursorSteps<T>(undo: UndoAcross, { save, find }: Keeper<T>) {
  return ViewPlugin.define((view) => {
    let before: T | undefined
    let isStepping = false
    // A single cursor is put back without this.
    const saved = (state: EditorState, selection: EditorSelection) => (selection.ranges.length > 1 || !selection.main.empty ? save(state, selection) : undefined)
    undo.added = ({ meta }) => {
      // More typing in the same step doesn't move where it began.
      if (!meta.has(CURSORS)) meta.set(CURSORS, before)
    }
    remembering.set(view, {
      during: (change) => {
        before = saved(view.state, getCM(view)?.virtualSelection ?? view.state.selection)
        isStepping = true
        try {
          return change()
        } finally {
          isStepping = false
        }
      },
      cursorsBefore: ({ meta }) => (meta.get(CURSORS) ? find(view.state, meta.get(CURSORS) as T) : null),
    })
    return {
      update({ docChanged, startState }) {
        // An undo is drawn when the text has changed already, so the old places aren't to be found in it.
        if (isStepping) return
        // Vim goes through several cursors by selecting each alone, which isn't where they were.
        const isOneOfMany = startState.selection.ranges.length === 1 && getCM(view)?.virtualSelection
        if (docChanged ? !isOneOfMany : startState.selection.ranges.length > 1) before = saved(startState, startState.selection)
      },
      destroy: () => void (undo.added = () => {}),
    }
  })
}
const remembering = new WeakMap<EditorView, { during: <R>(change: () => R) => R; cursorsBefore: (item: Item) => EditorSelection | null }>()

/** Undoes or redoes one step. Returns what it selected or where it put several cursors, if it did. */
function step(view: EditorView, direction: 'undo' | 'redo') {
  const manager = view.state.facet(undoManager)
  if (!manager) return
  const cursors = remembering.get(view)
  const change = () => manager[direction]() as Item | null | undefined
  const undone = cursors ? cursors.during(change) : change()
  const restored = undone && cursors?.cursorsBefore(undone)
  if (!restored) return
  const vim = getCM(view)?.state.vim
  const selection = vim && !vim.insertMode ? onCharacters(view.state, restored) : restored
  view.dispatch({ selection, scrollIntoView: true })
  return selection
}

const stepKey = (direction: 'undo' | 'redo') => (view: EditorView) => {
  step(view, direction)
  // Handled even with nothing left to undo, so the key doesn't fall through to the browser.
  return true
}

/** Makes one edit undoable by itself, apart from what was typed just before and after it. */
export function asOwnStep(view: EditorView, edit: () => void) {
  view.state.facet(undoManager)?.stopCapturing()
  edit()
  view.state.facet(undoManager)?.stopCapturing()
}

/** Makes each vim command, and each visit to insert mode, its own undo step, however long it takes. */
const vimSteps = ViewPlugin.define(
  (view) => {
    const undo = view.state.facet(undoManager)
    const endStep = () => undo?.stopCapturing()
    // `cw` and what is typed after it belong together.
    const commandDone = () => vim && onceCommandEnds(vim, endStep)
    const modeChanged = () => {
      if (undo) undo.captureTimeout = vim?.state.vim?.insertMode ? Infinity : PAUSE
    }
    let vim: CodeMirror | null = null
    const follow = () => {
      vim = getCM(view)
      vim?.on('vim-command-done', commandDone)
      vim?.on('vim-mode-change', modeChanged)
      modeChanged()
    }
    follow()
    return {
      update({ transactions, docChanged }) {
        if (getCM(view) !== vim) {
          follow()
          endStep()
        } else if (vim?.state.vim?.insertMode && !docChanged && transactions.some((tr) => tr.isUserEvent('select'))) {
          // As in Vim, moving the cursor while typing starts a new step.
          endStep()
        }
      },
      destroy() {
        if (undo) undo.captureTimeout = PAUSE
        endStep()
      },
    }
  },
  {
    eventObservers: {
      // So that a command doesn't join an edit made without vim just before it.
      keydown(_, view) {
        const vim = getCM(view)?.state.vim
        if (vim && !vim.insertMode) view.state.facet(undoManager)?.stopCapturing()
      },
      // To the box for a line to go to, say. Nothing has the focus instead when the window loses it.
      blur({ relatedTarget }, view) {
        if (relatedTarget && getCM(view)) view.state.facet(undoManager)?.stopCapturing()
      },
    },
  },
)

/** Use without CodeMirror's own history, which would undo other people's edits too. */
export const sharedUndo = (undo: Undo): Extension => [
  undoManager.of(undo),
  vimSteps,
  keymap.of([
    { key: 'Mod-z', run: stepKey('undo'), preventDefault: true },
    { key: 'Mod-y', mac: 'Mod-Shift-z', run: stepKey('redo'), preventDefault: true },
    { key: 'Mod-Shift-z', run: stepKey('redo'), preventDefault: true },
  ]),
  // From the browser's own menus.
  EditorView.domEventHandlers({
    beforeinput: ({ inputType }, view) => (inputType === 'historyUndo' ? stepKey('undo')(view) : inputType === 'historyRedo' && stepKey('redo')(view)),
  }),
]

// Vim's `u` and Ctrl+R call these, which otherwise reach for CodeMirror's history.
const { undo, redo } = CodeMirror.commands
CodeMirror.commands.undo = (cm) => (cm.cm6.state.facet(undoManager) ? onceForAllCursors(cm, () => step(cm.cm6, 'undo')) : undo(cm))
CodeMirror.commands.redo = (cm) => (cm.cm6.state.facet(undoManager) ? onceForAllCursors(cm, () => step(cm.cm6, 'redo')) : redo(cm))
