/** What is wrong with a text, underlined in it. */
import { unfoldEffect } from '@codemirror/language'
import { type Diagnostic, forEachDiagnostic, nextDiagnostic, previousDiagnostic, setDiagnostics } from '@codemirror/lint'
import { type EditorState, type Extension, StateEffect, StateField, Text } from '@codemirror/state'
import { type Command, EditorView, tooltips } from '@codemirror/view'

import { rangeOf, type Section, shownLines } from './buffer-edit'
import { foldsIn, sectionsIn, textIn } from './multibuffer'
import { isSameText, offsetIn, type Point, pointIn, type ShownText } from './view'
import { defineJump } from './vim'

export type Place = { line: number; column: number }
/** Something wrong with a stretch of the text. */
export type Mark = Place & { endLine: number; endColumn: number; severity: 'error' | 'warning'; message: string }

export function offsetOf(doc: Text, { line, column }: Place) {
  const { from, to } = doc.line(Math.min(Math.max(1, line), doc.lines))
  return Math.min(from + column - 1, to)
}

export function toDiagnostic(doc: Text, { severity, message, endLine, endColumn, ...start }: Mark): Diagnostic {
  let from = offsetOf(doc, start)
  let to = Math.max(from, offsetOf(doc, { line: endLine, column: endColumn }))
  if (from === to) {
    // Nothing to underline, as where something is missing: take the character beside it.
    const line = doc.lineAt(from)
    if (to < line.to) to++
    else if (from > line.from) from--
  }
  return { from, to, severity, message }
}

/** Like CodeMirror's own, which leaves a fold closed when the mark ends where the fold does. */
const goToMark = (go: Command): Command => (view) => {
  if (!go(view)) return false
  const { from, to } = view.state.selection.main
  const folds = foldsIn(view.state, from, to).filter((fold) => fold.from < to && fold.to > from)
  if (folds.length > 0) view.dispatch({ effects: [...folds.map((fold) => unfoldEffect.of(fold)), EditorView.scrollIntoView(to)] })
  return true
}
export const nextMark = goToMark(nextDiagnostic)

defineJump(']d', (view) => {
  const { head } = view.state.selection.main
  let end = head
  // The next one after the cursor can be the one it is in.
  forEachDiagnostic(view.state, (_, from, to) => {
    if (from <= head && head < to) end = Math.max(end, to)
  })
  if (end > head) view.dispatch({ selection: { anchor: end } })
  return nextMark(view)
})
const previousMark = goToMark(previousDiagnostic)
defineJump('[d', (view) => {
  const { head } = view.state.selection.main
  let isPastEnd = false
  // One that ends right before the cursor is left out otherwise.
  forEachDiagnostic(view.state, (_, from, to) => {
    if (from < head && to === head) isPastEnd = true
  })
  if (isPastEnd && head < view.state.doc.length) view.dispatch({ selection: { anchor: head + 1 } })
  return previousMark(view)
})

/** Popups stay between the editor's left and right edges, so they don't cover the panels beside it. */
export const popupsInside: Extension = [
  tooltips({
    tooltipSpace: (view) => {
      const { left, right } = view.dom.getBoundingClientRect()
      return { left, right, top: 0, bottom: window.innerHeight }
    },
  }),
  // For `maxWidth` in the theme: popups are placed in the window, so a percentage would be of that.
  EditorView.updateListener.of(({ geometryChanged, view }) => {
    if (geometryChanged) view.dom.style.setProperty('--editor-width', `${view.dom.clientWidth}px`)
  }),
]

export type FileMark = Mark & { path: string }

/** A mark at the characters it was made for, whatever is typed around them. */
type Anchored = { mark: FileMark; id: ShownText['id']; from: Point; to: Point }
type Marks = { all: FileMark[]; anchored: Map<FileMark, Anchored> }

const setMarks = StateEffect.define<FileMark[]>()

/** Marks whose file isn't there yet get their place once it is. */
function anchor(all: FileMark[], old: Marks['anchored'], sections: Section[]): Marks {
  const texts = new Map(sections.flatMap((section) => (section.source ? [[section.file.path, textIn(section)!] as const] : [])))
  const docs = new Map<string, Text>()
  const anchored = new Map<FileMark, Anchored>()
  for (const mark of all) {
    const text = texts.get(mark.path)
    const before = old.get(mark)
    if (before && (!text || isSameText(before.id, text.id))) anchored.set(mark, before)
    else if (text) {
      const doc = docs.get(mark.path) ?? Text.of(text.text.toString().split('\n'))
      docs.set(mark.path, doc)
      const { from, to } = toDiagnostic(doc, mark)
      anchored.set(mark, { mark, id: text.id, from: pointIn(text, from), to: pointIn(text, to, -1) })
    }
  }
  return { all, anchored }
}

const marksIn = StateField.define<Marks>({
  create: () => ({ all: [], anchored: new Map() }),
  update(old, { state, startState, effects }) {
    const next = effects.find((effect) => effect.is(setMarks))?.value
    const sections = state.field(sectionsIn)
    if (!next && sections === startState.field(sectionsIn)) return old
    return anchor(next ?? old.all, next ? new Map() : old.anchored, sections)
  },
})

/** The end of what can be shown up to `end`: the last line shows no newline after it. */
function shownEnd(section: Section, end: number) {
  const source = section.source?.text ?? ''
  if (end !== source.length || !source.endsWith('\n')) return end
  const last = shownLines(section, 'now').at(-1)
  return last && last.at + last.length === end - 1 ? end - 1 : end
}

/** Each mark that is shown whole, in one piece of its file. */
function shownMarks(state: EditorState): Diagnostic[] {
  const sections = state.field(sectionsIn)
  const byPath = new Map(sections.map((section) => [section.file.path, section]))
  return [...state.field(marksIn).anchored.values()].flatMap(({ mark, from, to }) => {
    const section = byPath.get(mark.path)
    const text = section && textIn(section)
    const [start, end] = text ? [offsetIn(text, from), offsetIn(text, to)] : [null, null]
    const last = section && end !== null ? shownEnd(section, end) : null
    const range = start !== null && last !== null && start < last && rangeOf(sections, mark.path, start, last)
    return range ? { ...range, severity: mark.severity, message: mark.message } : []
  })
}

function isShown(state: EditorState, marks: Diagnostic[]) {
  const keyOf = ({ severity, message }: Diagnostic, from: number, to: number) => JSON.stringify([from, to, severity, message])
  const shown: string[] = []
  forEachDiagnostic(state, (mark, from, to) => shown.push(keyOf(mark, from, to)))
  return shown.toSorted().join() === marks.map((mark) => keyOf(mark, mark.from, mark.to)).toSorted().join()
}

/** Underlines what is wrong in the files of a multibuffer. */
export const fileMarks: Extension = [
  marksIn,
  EditorView.updateListener.of(({ view, state, startState }) => {
    if (state.field(marksIn) === startState.field(marksIn)) return
    queueMicrotask(() => {
      const { state } = view
      // What was just typed isn't in the shared text yet, and the marks there move along by themselves.
      if (!view.dom.isConnected || state.field(sectionsIn).some(({ isTyped }) => isTyped)) return
      const marks = shownMarks(state)
      if (!isShown(state, marks)) view.dispatch(setDiagnostics(state, marks))
    })
  }),
]

export const showMarks = (marks: FileMark[]) => ({ effects: setMarks.of(marks) })
