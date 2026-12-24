import { EditorState, type TransactionSpec } from '@codemirror/state'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { endOf, gapsOf, placeAt, positionOf } from '../../src/lib/buffer-edit.ts'
import type { BufferFile, FrozenText, LiveText } from '../../src/lib/diff-buffer.ts'
import { type Shown, showing } from '../../src/lib/excerpts.ts'
import { editing, editsOf, liveTexts, save, sectionsIn, settle, showChanged, showFiles } from '../../src/lib/multibuffer.ts'
import { typed } from '../../src/lib/redrawn.ts'
import { UndoAcross } from '../../src/lib/undo.ts'

export function live(text: string, doc = new Y.Doc()): Shown<LiveText> {
  const shared = doc.getText('content')
  if (text) shared.insert(0, text)
  return { id: { document: doc.guid }, text: shared, awareness: new Awareness(doc), excerpts: 'all' }
}
export const frozen = (text: string, path = 'a.txt'): Shown<FrozenText> => ({ id: { path, commit: 'old' }, text, excerpts: 'all' })

/** A text with only these lines of it shown, counted from 1. */
export function part<T extends LiveText | FrozenText>(text: T, ...parts: [first: number, last: number][]): Shown<T> {
  const lines = text.text.toString().split('\n')
  const startOf = (line: number) => lines.slice(0, line - 1).reduce((sum, { length }) => sum + length + 1, 0)
  return showing(text, parts.map(([first, last]) => ({ from: startOf(first), to: startOf(last) })))!
}

const signs = { same: ' ', added: '+', removed: '-', note: '', closed: '' }

/** The multibuffer's state with shared texts, put together as its component does but without a page. */
export class Buffer {
  state = EditorState.create({ extensions: [EditorState.allowMultipleSelections.of(true), sectionsIn, editing] })
  readonly undo = new UndoAcross(() => liveTexts(this.state))

  private followed = new Set<Y.Text>()

  constructor(files: BufferFile[]) {
    this.show(files)
  }

  show(files: BufferFile[]) {
    this.dispatch(showFiles(this.state, files))
    for (const text of liveTexts(this.state)) {
      if (this.followed.has(text)) continue
      this.followed.add(text)
      text.observe(({ transaction, delta }) => {
        const spec = showChanged(this.state, text, transaction.origin instanceof Y.UndoManager, false, editsOf(delta))
        if (spec) this.dispatch(spec)
      })
    }
  }

  dispatch(spec: TransactionSpec) {
    const tr = this.state.update(spec)
    this.state = tr.state
    for (const effect of tr.effects) if (effect.is(typed)) save(this.state, effect.value, this.undo)
    const settled = settle(this.state)
    if (settled) this.dispatch(settled)
  }

  get sections() {
    return this.state.field(sectionsIn)
  }
  /** Every line with `+`, `-` or a space before it. */
  get lines() {
    return this.sections.flatMap(({ lines }) => lines.map(({ kind, text }) => signs[kind] + text))
  }
  /** The same with `…` where lines are left out. */
  get excerpts() {
    return this.sections.flatMap((section) => {
      const gaps = gapsOf(section)
      const below = gaps.some(({ isBelow }) => isBelow) ? ['…'] : []
      return [...section.lines.flatMap(({ kind, text, gap }) => [...(gap ? ['…'] : []), signs[kind] + text]), ...below]
    })
  }
  get numbers() {
    return this.sections.flatMap(({ lines }) => lines.map(({ number }) => number))
  }

  /** Where a line starts that has just this text. */
  startOf(line: string) {
    const { doc } = this.state
    for (let n = 1; n <= doc.lines; n++) if (doc.line(n).text === line) return doc.line(n).from
    throw new Error(`No line is ${line}`)
  }
  endOfLine = (line: string) => this.startOf(line) + line.length
  end = (path: string) => endOf(this.sections.find(({ file }) => file.path === path)!)
  positionOf = (path: string, offset: number) => positionOf(this.sections, { path, offset })
  placeAt = (pos: number) => placeAt(this.sections, pos)

  /** Types over a stretch, with the cursor after it. */
  type(insert: string, from: number, to = from) {
    this.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: insert ? 'input.type' : 'delete' })
  }
}
