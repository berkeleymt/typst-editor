import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { indentWithTab } from '@codemirror/commands'
import { codeFolding, foldedRanges, foldEffect, foldKeymap, unfoldEffect } from '@codemirror/language'
import { highlightSelectionMatches } from '@codemirror/search'
import { Annotation, ChangeSet, Compartment, EditorSelection, EditorState, type Extension, Prec, RangeSetBuilder, type SelectionRange, StateEffect, StateField, Transaction, type TransactionSpec } from '@codemirror/state'
import { type Command, Decoration, type DecorationSet, drawSelection, EditorView, getDialog, gutter, GutterMarker, gutterLineClass, highlightActiveLine, keymap, showDialog, WidgetType } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { getCM, Vim, vim } from '@replit/codemirror-vim'
import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import * as Y from 'yjs'

import { afterEdit, applyEdit, type Edit, editBetween, editIn, editInPlace, endOf, type Fold, foldsAfter, foldsOver, moverBetween, moveThrough, type Place, placeAt, positionOf, removedAt, removedPosition, type Section, sectionsOf } from '@/lib/buffer-edit'
import { commandOf, matchKeymap } from '@/lib/cursors'
import { compareLines } from '@/lib/compare-lines'
import { type BufferFile, type BufferLine, linesOf } from '@/lib/diff-buffer'
import { defaultKeys, escapes, searchKeys } from '@/lib/editor-setup'
import { Jumps } from '@/lib/jumps'
import { typstSyntax, typstTokens } from '@/lib/typst-syntax'
import type { SavedView } from '@/lib/tabs'
import { sharedUndo, UndoAcross } from '@/lib/undo'
import { foldLeft, isSameText, type Left, offsetIn, type Point, pointIn, rowAtTop, selectionOf, selectionsLeft, type ShownText, type View } from '@/lib/view'
import { watchVim } from './code-editor'
import { codeColors, codeTheme } from './code-theme'
import { keyRepeat } from './key-repeat'
import { hints, sayAtCursor } from './read-only'
import { color, font, text } from './tokens.stylex'

const HEADER = 30

const styles = stylex.create({
  root: { position: 'relative', height: '100%', minHeight: 0, overflow: 'hidden' },
  editor: { height: '100%' },
  stuck: { position: 'absolute', insetInline: 0, top: 0, zIndex: 5, overflow: 'hidden' },
  covered: { visibility: 'hidden' },
  header: {
    display: 'flex',
    alignItems: 'center',
    height: HEADER,
    paddingInline: 12,
    backgroundColor: color.strip,
    fontFamily: font.ui,
    fontSize: text.body,
  },
})

type Change = { from: number; to: number; insert: string }

/**
 * The changes from one text to another by whole lines, so that a cursor in a
 * line that stays is still in it after. Each file is compared with itself only.
 */
function lineChanges(old: Section[], next: Section[]): Change[] {
  const changes: Change[] = []
  const replace = (from: number, to: number, insert: string) => {
    const last = changes.at(-1)
    if (last?.to === from) {
      last.to = to
      last.insert += insert
    } else if (from < to || insert) changes.push({ from, to, insert })
  }
  // A removed line isn't the same as a current one with its text.
  const linesIn = (section: Section) => section.lines.map(({ kind, text }) => `${kind === 'removed' ? '-' : '+'}${text}\n`)
  const textIn = (lines: string[]) => lines.map((line) => line.slice(1)).join('')
  let i = 0
  let at = 0
  const drop = (until: number) => {
    for (; i < until; i++) {
      const end = endOf(old[i]) + 1
      replace(at, end, '')
      at = end
    }
  }
  for (const section of next) {
    const match = old.findIndex((s, n) => n >= i && s.file.path === section.file.path)
    const lines = linesIn(section)
    if (match < 0) {
      replace(at, at, textIn(lines))
      continue
    }
    drop(match)
    const before = linesIn(old[i])
    const parts = compareLines(before, lines, 100) ?? [
      { removed: true, added: false, value: before },
      { removed: false, added: true, value: lines },
    ]
    for (const { added, removed, value } of parts) {
      const text = textIn(value)
      if (added) replace(at, at, text)
      else {
        if (removed) replace(at, at + text.length, '')
        at += text.length
      }
    }
    i++
  }
  drop(old.length)

  // The last line has no line break after it in the buffer.
  const end = at - 1
  const last = changes.at(-1)
  if (at > 0 && last?.to === at) {
    if (last.from === at) Object.assign(last, { from: end, to: end, insert: `\n${last.insert.slice(0, -1)}` })
    else if (last.insert) Object.assign(last, { to: end, insert: last.insert.slice(0, -1) })
    else Object.assign(last, { from: Math.max(last.from - 1, 0), to: end })
  } else if (at === 0 && last) last.insert = last.insert.slice(0, -1)
  return changes
}

class NumberMarker extends GutterMarker {
  readonly line: BufferLine
  constructor(line: BufferLine) {
    super()
    this.line = line
  }
  eq(other: NumberMarker) {
    return other.line.number === this.line.number && other.line.kind === this.line.kind
  }
  toDOM() {
    return document.createTextNode(String(this.line.number ?? ''))
  }
}

class RowClass extends GutterMarker {
  readonly elementClass: string
  constructor(elementClass: string) {
    super()
    this.elementClass = elementClass
  }
}
const rowClasses = { added: new RowClass('cm-diff-added'), removed: new RowClass('cm-diff-removed') }

/** Where React draws a file's header; the same element for as long as the file is there. */
class HeaderWidget extends WidgetType {
  readonly dom: HTMLElement
  constructor(dom: HTMLElement) {
    super()
    this.dom = dom
  }
  eq(other: HeaderWidget) {
    return other.dom === this.dom
  }
  toDOM() {
    return this.dom
  }
  get estimatedHeight() {
    return HEADER
  }
  ignoreEvent() {
    return true
  }
}

/** What the buffer needs to draw files again: the elements for their headers, and their lines. */
type Source = { headerOf: (path: string) => HTMLElement; readLines: (file: BufferFile) => BufferLine[] }
type Drawn = {
  decorations: DecorationSet
  rows: Map<number, BufferLine>
  gutters: ReturnType<typeof gutterRows>
  sections: Section[]
  source: Source
  /** Something was typed, and its file isn't compared again yet. */
  isTyped: boolean
}
const setDrawn = StateEffect.define<Drawn>()
const drawn = StateField.define<Drawn | null>({
  create: () => null,
  update: (old, tr) => tr.effects.find((e) => e.is(setDrawn))?.value ?? old,
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value?.decorations ?? Decoration.none),
    gutterLineClass.compute([field], (state) => state.field(field)?.gutters ?? new RangeSetBuilder<GutterMarker>().finish()),
  ],
})

function gutterRows(rows: Map<number, BufferLine>) {
  const builder = new RangeSetBuilder<GutterMarker>()
  for (const [from, { kind }] of rows) if (kind === 'added' || kind === 'removed') builder.add(from, from, rowClasses[kind])
  return builder.finish()
}

/** Colors one side of a file on its own, so that a removed line never changes how the ones after it look. */
function colorSide({ lines, from }: Section, side: 'added' | 'removed', add: (from: number, to: number, value: Decoration) => void) {
  const shown: { at: number; pos: number; length: number; isOurs: boolean }[] = []
  let source = ''
  let pos = from
  for (const { kind, text } of lines) {
    if (kind === 'same' || kind === side) {
      shown.push({ at: source.length, pos, length: text.length, isOurs: kind === side || side === 'added' })
      source += `${text}\n`
    }
    pos += text.length + 1
  }
  let i = 0
  highlightTree(typstSyntax.parser.parse(source), codeColors, (start, end, cls) => {
    while (i + 1 < shown.length && shown[i + 1].at <= start) i++
    for (let j = i; j < shown.length && shown[j].at < end; j++) {
      const { at, pos, length, isOurs } = shown[j]
      const [a, b] = [Math.max(start, at), Math.min(end, at + length)]
      if (isOurs && a < b) add(pos + a - at, pos + b - at, Decoration.mark({ class: cls }))
    }
  })
}

const lineLooks = {
  added: Decoration.line({ class: 'cm-diff-added' }),
  removed: Decoration.line({ class: 'cm-diff-removed' }),
  note: Decoration.line({ class: 'cm-diff-note' }),
}
const word = Decoration.mark({ class: 'cm-diff-word' })

type Found = { from: number; to: number; value: Decoration }
const looks = new WeakMap<BufferLine[], Found[]>()

/** How a file's lines look, with positions from its start. */
function looksOf({ file, lines }: Section): Found[] {
  let found = looks.get(lines)
  if (found) return found
  found = []
  const add = (from: number, to: number, value: Decoration) => found!.push({ from, to, value })
  let pos = 0
  for (const line of lines) {
    if (line.kind !== 'same') add(pos, pos, lineLooks[line.kind])
    for (const { from, to } of line.words) if (from < to) add(pos + from, pos + to, word)
    pos += line.text.length + 1
  }
  if (file.path.endsWith('.typ')) {
    colorSide({ file, lines, from: 0 }, 'added', add)
    colorSide({ file, lines, from: 0 }, 'removed', add)
  }
  looks.set(lines, found)
  return found
}

function draw(sections: Section[], source: Source, isTyped = false): Drawn {
  const all: { from: number; to: number; value: Decoration }[] = []
  const rows = new Map<number, BufferLine>()
  for (const section of sections) {
    all.push({ from: section.from, to: section.from, value: Decoration.widget({ widget: new HeaderWidget(source.headerOf(section.file.path)), block: true, side: -1 }) })
    for (const { from, to, value } of looksOf(section)) all.push({ from: section.from + from, to: section.from + to, value })
    let pos = section.from
    for (const line of section.lines) {
      rows.set(pos, line)
      pos += line.text.length + 1
    }
  }
  return { decorations: Decoration.set(all.map(({ from, to, value }) => value.range(from, to)), true), rows, gutters: gutterRows(rows), sections, source, isTyped }
}

/** The file with its text as it is now. */
const latest = (file: BufferFile): BufferFile => ('live' in file && file.live ? { ...file, after: file.live.toString() } : file)

const isRedrawn = Annotation.define<boolean>()

/** Shows `files` in place of what is there. `move` says where each end of the selection goes, if it isn't where the text around it goes; `isEnd` is for the end of selected whole lines. */
function redraw(state: EditorState, files: BufferFile[], source: Source, move: (pos: number, isEnd: boolean) => Place | null, selection = state.selection): TransactionSpec {
  const old = state.field(drawn)?.sections ?? []
  const next = sectionsOf(files, source.readLines)
  const changes = ChangeSet.of(lineChanges(old, next), state.doc.length)

  const folded = rangesIn(foldedRanges(state).map(changes), 0, changes.newLength)
  const folds = foldsAfter(old, next, foldsIn(state, 0, state.doc.length))
  const isIn = (some: Fold[], { from, to }: Fold) => some.some((f) => f.from === from && f.to === to)
  const to = (pos: number, other: number) => {
    const at = Math.min(pos, state.doc.length)
    const isStart = at < state.doc.length && at === state.doc.lineAt(at).from
    // A selection of whole lines ends with the last one's line break, so lines added after that stay out of it.
    const isEnd = isStart && pos > other
    const place = move(pos, isEnd)
    // At the start of a line, it stays with that line when others come above it.
    return (place && positionOf(next, place)) ?? changes.mapPos(at, isStart && !isEnd ? 1 : -1)
  }
  const ranges = selection.ranges.map(({ anchor, head }) => {
    const [a, h] = [to(anchor, head), to(head, anchor)]
    // All that was selected was replaced.
    return (h - a) * (head - anchor) < 0 ? EditorSelection.cursor(h) : EditorSelection.range(a, h)
  })
  const { head } = ranges[selection.mainIndex]
  return {
    changes,
    selection: EditorSelection.create(ranges, selection.mainIndex),
    effects: [
      setDrawn.of(draw(next, source)),
      ...folded.filter((f) => !isIn(folds, f)).map((f) => unfoldEffect.of(f)),
      ...folds.filter((f) => !isIn(folded, f) && (head <= f.from || head >= f.to)).map((f) => foldEffect.of(f)),
    ],
    annotations: isRedrawn.of(true),
  }
}

/** Follows a place in a file to where it is in the text that file has now. */
function follow(sections: Section[], files: BufferFile[]) {
  const movers = new Map<string, (offset: number) => number>()
  return (pos: number, isEnd: boolean) => {
    const place = isEnd ? null : placeAt(sections, pos)
    const old = place && sections.find((s) => s.file.path === place.path)?.source
    const now = place && files.find((f) => f.path === place.path)
    if (!place || old === undefined || old === null || !now || 'note' in now) return null
    const mover = movers.get(place.path) ?? moverBetween(old, now.after)
    movers.set(place.path, mover)
    return { ...place, offset: mover(place.offset) }
  }
}

/** What was typed, as edits to each file's text, to make one after another. */
type Typed = { path: string; edits: Edit[] }
const typed = StateEffect.define<Typed[]>()

/** With more changes at once than this, as in replacing everywhere, the files are compared again right away: drawing each change in place takes longer. */
const MOST_IN_PLACE = 50

const NOT_HERE = "Removed lines can't be changed"

/** Why typing in this file does nothing. */
function whyNot(file: BufferFile | undefined) {
  if (!file?.canEdit) return "This can't be changed"
  if (!('live' in file)) return 'Press Edit file to change this'
  return file.live ? NOT_HERE : 'Still connecting. Try again in a moment'
}

/** Turns what is typed in the buffer into edits of the files it shows. */
const editing = EditorState.transactionFilter.of(asEdits)
function asEdits(tr: Transaction): TransactionSpec | readonly TransactionSpec[] {
  const shown = tr.startState.field(drawn)
  if (!tr.docChanged || tr.annotation(isRedrawn) || !shown) return tr
  const { sections, source } = shown
  const { head } = tr.startState.selection.main

  const changes: { from: number; to: number; insert: string; start: number; end: number; edits: { path: string; edit: Edit }[] }[] = []
  const ends = sections.map(endOf)
  const lastEdits = new Map<string, Edit>()
  const isReplacingAll = tr.isUserEvent('input.replace.all')
  let isBetweenFiles = false
  let isClipped = false
  tr.changes.iterChanges((from, to, start, end, inserted) => {
    // The line break before a file's first line isn't in either file.
    const isBetween = to === from + 1 && sections.some((s) => s.from === to)
    if (isBetween && head === to && !isReplacingAll) isBetweenFiles = true
    const insert = inserted.toString()
    let left = insert
    const edits: { path: string; edit: Edit }[] = []
    sections.forEach((section, i) => {
      if ((isBetween && isReplacingAll) || section.from > to || ends[i] < from || !('live' in section.file && section.file.live)) return
      const { path } = section.file
      const whole = editIn(section, from, to, left, i === sections.length - 1, tr.isUserEvent('input.replace'))
      // On both sides of a removed line is the same line break.
      const edit = whole && afterEdit(whole, lastEdits.get(path))
      if (edit !== whole) isClipped = true
      if (!edit) return
      edits.push({ path, edit })
      lastEdits.set(path, edit)
      left = ''
    })
    changes.push({ from, to, insert, start, end, edits: left ? [] : edits })
  }, true)
  if (isBetweenFiles) return []
  // It would trade places with a line of the file beside it.
  if (tr.isUserEvent('move.line') && changes.some(({ from, to }) => sections.some((s) => from < s.from && s.from <= to))) return { effects: sayAtCursor("Lines can't be moved to another file") }
  const possible = changes.filter((c) => c.edits.length > 0)
  if (isReplacingAll && possible.length > 0 && possible.length < changes.length) {
    const spec = { changes: possible.map(({ from, to, insert }) => ({ from, to, insert })), userEvent: 'input.replace.all' }
    return asEdits(tr.startState.update({ ...spec, filter: false }))
  }
  const { doc } = tr.startState
  const { ranges } = tr.startState.selection
  const dropped = new Set(changes.filter((c) => c.edits.length === 0))
  // Brackets and comment marks come in pairs, and one can't be left without the other.
  const together = (pair: typeof changes) => pair.length === 2 && pair.some((c) => dropped.has(c)) && pair.forEach((c) => dropped.add(c))
  for (const { from, to, empty } of dropped.size > 0 ? ranges : []) {
    if (!empty) together(changes.filter((c) => c.from === c.to && (c.from === from || c.from === to)))
  }
  const isMark = (mark: string, { from, to, insert }: (typeof changes)[number]) => (insert + doc.sliceString(from, to)).trim() === mark
  changes.forEach((c, i) => {
    if (dropped.size > 0 && i > 0 && isMark('/*', changes[i - 1]) && isMark('*/', c)) together([changes[i - 1], c])
  })
  const kept = changes.filter((c) => !dropped.has(c))
  if (ranges.length > 1 && !tr.isUserEvent('move.line') && kept.length > 0 && kept.length < changes.length) {
    const back = ChangeSet.of([...dropped].toSorted((a, b) => a.start - b.start).map(({ from, to, start, end }) => ({ from: start, to: end, insert: doc.slice(from, to) })), tr.newDoc.length)
    // The cursors that can't change anything here go away, and the others go on.
    const canGoOn = ({ from, to }: SelectionRange) => {
      const own = changes.find((c) => c.from === from && c.to === to)
      const near = own ? [own] : changes.filter((c) => c.from <= to && c.to >= from)
      return near.length === 0 || near.some((c) => !dropped.has(c))
    }
    const next = tr.newSelection
    const left = next.ranges.length === ranges.length ? next.ranges.filter((_, i) => canGoOn(ranges[i])) : []
    const selection = left.length > 0 ? EditorSelection.create(left, Math.max(left.indexOf(next.main), 0)) : next
    return asEdits(
      tr.startState.update({
        changes: kept.map(({ from, to, insert }) => ({ from, to, insert })),
        selection: selection.map(back),
        effects: StateEffect.mapEffects(tr.effects, back),
        userEvent: tr.annotation(Transaction.userEvent),
        scrollIntoView: tr.scrollIntoView,
        filter: false,
      }),
    )
  }
  if (changes.some((c) => c.edits.length === 0 && c.insert) || kept.length === 0) {
    const section = sections.findLast((s) => s.from <= head)
    const effects = sayAtCursor(whyNot(section?.file))
    // Replace goes on to the next match.
    return tr.isUserEvent('input.replace') ? { effects, selection: tr.newSelection.map(tr.changes.invertedDesc), scrollIntoView: true } : { effects }
  }

  // From the end on, so that each edit's place still counts for the ones after it.
  const byFile = new Map<string, Edit[]>()
  for (const { edits } of changes.toReversed()) {
    for (const { path, edit } of edits) {
      if (!byFile.has(path)) byFile.set(path, [])
      byFile.get(path)!.push(edit)
    }
  }
  const textNow = (section: Section) => (byFile.get(section.file.path) ?? []).reduce(applyEdit, section.source ?? '')
  const effect = typed.of([...byFile].map(([path, edits]) => ({ path, edits })))

  let inPlace: Section[] | null = isClipped || changes.length > MOST_IN_PLACE ? null : sections
  for (const { from, to, insert, edits } of inPlace ? changes.toReversed() : []) {
    const section = edits.length === 1 && sections.find((s) => s.file.path === edits[0].path)
    inPlace = section && inPlace ? editInPlace(inPlace, from, to, insert, textNow(section)) : null
  }
  if (inPlace) return [tr, { effects: [setDrawn.of(draw(inPlace, source, true)), effect] }]
  // It would move the removed line instead, into the text.
  const isInTheWay = () => isClipped || !changes.every(({ from, to, insert, edits }) => edits.length === 1 && editInPlace(sections, from, to, insert, ''))
  if (tr.isUserEvent('move.line') && isInTheWay()) return { effects: sayAtCursor(NOT_HERE) }

  const files = sections.map((section): BufferFile => ('note' in section.file ? section.file : { ...section.file, after: textNow(section) }))
  const moved = ({ path, offset }: Place) => ({ path, offset: (byFile.get(path) ?? []).reduce(moveThrough, offset) })
  const back = tr.changes.invertedDesc
  const move = (pos: number): Place | null => {
    const change = changes.find((c) => c.start <= pos && pos <= c.end && c.edits.length > 0)
    if (!change) {
      const place = placeAt(sections, back.mapPos(pos))
      return place && moved(place)
    }
    const { path, edit } = change.edits[0]
    const before = (byFile.get(path) ?? []).filter((e) => e.at < edit.at).reduce((sum, e) => sum + e.insert.length - e.remove, 0)
    return { path, offset: edit.at + before + Math.min(Math.max(pos - change.start + (edit.lead ?? 0), 0), edit.insert.length) }
  }
  const { effects, ...rest } = redraw(tr.startState, files, source, move, tr.newSelection)
  const event = tr.annotation(Transaction.userEvent)
  return { ...rest, effects: [...(effects as StateEffect<unknown>[]), effect], scrollIntoView: tr.scrollIntoView, userEvent: event }
}

/** Vim opens a line above by going to the end of the one before, which at the top of a file is in another file. */
const openAtTop = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      const cm = getCM(view)
      const state = cm?.state.vim
      if (event.key !== 'O' || event.ctrlKey || event.metaKey || !cm || !state || state.insertMode || state.visualMode) return false
      if (state.inputState.operator || state.inputState.keyBuffer.length > 0) return false
      const { from } = view.state.doc.lineAt(view.state.selection.main.head)
      const { sections } = view.state.field(drawn) ?? { sections: [] }
      if (from === 0 || !sections.some((s) => s.from === from) || !placeAt(sections, from)) return false
      view.dispatch({ changes: { from, insert: '\n' }, selection: { anchor: from }, userEvent: 'input' })
      Vim.handleKey(cm, 'i', 'user')
      return true
    },
  }),
)

const typstData = EditorState.languageData.of((state, pos) => {
  const section = state.field(drawn)?.sections.findLast((s) => s.from <= pos)
  return section?.file.path.endsWith('.typ') ? [typstTokens] : []
})

const look = EditorView.theme({
  '.cm-content': { paddingBlock: '0 40vh' },
  // Headers go edge to edge, over the line numbers.
  // A whole number of stripes to a line, so they run on evenly from one removed line to the next.
  '.cm-content, .cm-gutters': { lineHeight: 'round(1.65em, 2px)' },
  '.cm-gutters': { zIndex: '1' },
  '.cm-diff-header': { position: 'relative', zIndex: '2', marginLeft: 'calc(-1 * var(--numbers))' },
  '.cm-diff-numbers .cm-gutterElement': { minWidth: '40px', paddingInline: '8px 10px', textAlign: 'right' },
  '.cm-gutterElement.cm-diff-added': { backgroundColor: color.diffAddedNumber, color: color.diffAdded },
  '.cm-gutterElement.cm-diff-removed': { backgroundColor: color.diffDeletedNumber, color: color.diffDeleted },
  '.cm-gutterElement:is(.cm-diff-added, .cm-diff-removed)': { position: 'relative' },
  '.cm-gutterElement:is(.cm-diff-added, .cm-diff-removed)::before': { content: '""', position: 'absolute', insetBlock: '0', left: '0', width: '6px' },
  '.cm-gutterElement.cm-diff-added::before': { backgroundColor: color.diffAdded },
  // Striped, as in the gutter of the editor.
  '.cm-gutterElement.cm-diff-removed::before': { backgroundImage: `linear-gradient(0deg, transparent 50%, ${color.diffDeleted} 50%)`, backgroundSize: '2px 2px' },
  '.cm-line.cm-diff-added': { backgroundColor: color.diffAddedLine },
  '.cm-line.cm-diff-removed': { backgroundColor: color.diffDeletedLine },
  '.cm-diff-added .cm-diff-word': { backgroundColor: color.diffAddedWord },
  '.cm-diff-removed .cm-diff-word': { backgroundColor: color.diffDeletedWord },
  '.cm-line.cm-diff-note': { color: color.ink3, fontFamily: font.ui },
  '.cm-foldPlaceholder': { margin: '0', padding: '0 6px', fontFamily: font.ui, fontSize: text.small, cursor: 'pointer' },
})

const folding = codeFolding({
  preparePlaceholder: (state, { from, to }) => state.doc.lineAt(to).number - state.doc.lineAt(from).number + 1,
  placeholderDOM(_, onclick, count: number) {
    const button = document.createElement('button')
    button.className = 'cm-foldPlaceholder'
    button.textContent = `${count} unchanged lines`
    button.onclick = onclick
    return button
  },
})

/** Where the lines of a file as it is now start in the buffer, or the removed ones when it is deleted. */
function numberedRows({ lines, from }: Section) {
  const rows = lines.map(({ kind, number, text }) => {
    const row = { kind, number, from }
    from += text.length + 1
    return row
  }).filter(({ number }) => number !== undefined)
  const current = rows.filter(({ kind }) => kind !== 'removed')
  return (current.length > 0 ? current : rows).map(({ from }) => from)
}

/** By the numbers shown, which are those of the file the cursor is in. */
const goToLine: Command = (view) => {
  const open = getDialog(view, 'cm-goto-line')?.dom.querySelector('input')
  if (open) {
    open.select()
    return true
  }
  const lineAtCursor = () => {
    const { doc, selection } = view.state
    return view.state.field(drawn)?.rows.get(doc.lineAt(selection.main.head).from)?.number ?? 1
  }
  const { close, result } = showDialog(view, {
    class: 'cm-goto-line',
    label: view.state.phrase('Go to line'),
    input: { type: 'text', name: 'line', value: String(lineAtCursor()) },
    focus: true,
    submitLabel: view.state.phrase('go'),
  })
  void result.then((form) => {
    const asked = /^([+-]?)(\d+)$/.exec(form ? new FormData(form).get('line')!.toString().trim() : '')
    const { doc, selection } = view.state
    const here = doc.lineAt(selection.main.head).from
    const section = view.state.field(drawn)?.sections.findLast(({ from }) => from <= here)
    const rows = section ? numberedRows(section) : []
    if (!asked || rows.length === 0) view.dispatch({ effects: close })
    else {
      const [, sign, count] = asked
      // From a removed line, the lines around it count.
      const first = sign === '-' ? rows.filter((from) => from < here).length : sign ? rows.filter((from) => from <= here).length - 1 : -1
      const index = first + Number(count) * (sign === '-' ? -1 : 1)
      const anchor = rows[Math.max(0, Math.min(index, rows.length - 1))]
      const unfold = foldsIn(view.state, anchor, anchor).map((fold) => unfoldEffect.of(fold))
      view.dispatch({ effects: [close, ...unfold, EditorView.scrollIntoView(anchor, { y: 'center' })], selection: { anchor }, userEvent: 'select' })
    }
    view.focus()
  })
  return true
}

const numbers = gutter({
  class: 'cm-diff-numbers',
  lineMarker(view, { from }) {
    const line = view.state.field(drawn)?.rows.get(from)
    return line?.number === undefined ? null : new NumberMarker(line)
  },
  lineMarkerChange: (update) => update.startState.field(drawn) !== update.state.field(drawn),
  initialSpacer: () => new NumberMarker({ kind: 'same', text: '', number: 999, words: [] }),
})

function rangesIn(set: DecorationSet, from: number, to: number) {
  const found: Fold[] = []
  set.between(from, to, (from, to) => void found.push({ from, to }))
  return found
}
const foldsIn = (state: EditorState, from: number, to: number) => rangesIn(foldedRanges(state), from, to)

// A fold only opens by itself for a cursor strictly inside it, which a match at its end doesn't have.
const showMatches = EditorState.transactionExtender.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select.search')) return null
  const { from, to } = tr.selection.main
  return { effects: foldsIn(tr.startState, from, to).filter((fold) => fold.from < to && fold.to > from).map((fold) => unfoldEffect.of(fold)) }
})

/** The text of a section that is still edited. */
const liveOf = ({ file }: Section): ShownText | null => ('live' in file && file.live && file.document ? { id: { document: file.document }, text: file.live } : null)

/** The place in a file's text that a position shows, or else in its old text. */
function pointAt(sections: Section[], pos: number, side?: number): Point {
  const section = sections.findLast(({ from }) => from <= pos)!
  const live = liveOf(section)
  const place = live && placeAt(sections, pos)
  if (place) return pointIn(live, place.offset, side)
  return { ...(section.file.base ?? { path: section.file.path, commit: '' }), at: removedAt(section, pos) ?? 0 }
}

/** Null if it isn't there, or not yet. */
function posOf(sections: Section[], point: Point): number | null {
  for (const section of sections) {
    const { base, path, isLoading } = section.file
    if (isLoading) continue
    if ('commit' in point && base && isSameText(base, point)) return removedPosition(section, point.at)
    const live = liveOf(section)
    const offset = live && offsetIn(live, point)
    if (offset !== null) return positionOf(sections, { path, offset })
  }
  return null
}

function viewOf(editor: EditorView): View | null {
  const { state } = editor
  const sections = state.field(drawn)?.sections ?? []
  if (sections.length === 0) return null
  return {
    kind: 'left',
    ...selectionsLeft(state, (pos, side) => pointAt(sections, pos, side)),
    top: pointAt(sections, editor.scrollDOM.scrollTop === 0 ? 0 : rowAtTop(editor, HEADER)),
    folds: sections.flatMap((section) => {
      const live = liveOf(section)
      if (!live) return []
      return { text: live.id, folds: foldsIn(state, section.from, endOf(section)).map(({ from, to }) => foldLeft(from, to, (pos, side) => pointAt(sections, pos, side))) }
    }),
  }
}

/** Folds what was folded in files that just came, and opens the rest of them. */
function foldAsLeft(state: EditorState, view: Left, came: Section[]): StateEffect<Fold>[] {
  return came.flatMap((section) => {
    const live = liveOf(section)
    const left = live && view.folds.find(({ text }) => isSameText(text, live.id))
    if (!left) return []
    const parts = left.folds.flatMap(({ from, to }) => {
      const [start, end] = [offsetIn(live, from.inside), offsetIn(live, to.inside)]
      return start !== null && end !== null ? { from: start, to: end } : []
    })
    return [...foldsIn(state, section.from, endOf(section)).map((fold) => unfoldEffect.of(fold)), ...foldsOver(section, parts).map((fold) => foldEffect.of(fold))]
  })
}

type Props = {
  label: string
  files: BufferFile[]
  /** Brings a file into view; a new object each time, even for the same file. */
  jump?: { path: string }
  /** How this was left, which it goes back to unless there is a `jump`. */
  savedView?: SavedView
  collapsed?: Set<string>
  vimKeys?: boolean
  /** Someone here changed these files. */
  onEdit?: (paths: string[]) => void
  onVimMode?: (mode: string) => void
  header: (file: BufferFile) => ReactNode
  /** Shown between a file's header and its text. */
  below?: (file: BufferFile) => ReactNode
}

const none = new Set<string>()

/** Every file's changes as one text to read and edit, with one cursor, selection and search through all of it. */
export function DiffBuffer({ label, files, jump, savedView, collapsed = none, vimKeys = false, onEdit, onVimMode, header, below }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const [vimMode] = useState(() => new Compartment())
  const [headers] = useState(() => new Map<string, HTMLElement>())
  const [stuck, setStuck] = useState<{ path: string; shift: number } | null>(null)
  const isHeld = useRef(false)
  /** How it was left, and the documents that have their folds back. */
  const back = useRef<{ view: Left; came: Set<string>; isPlaced: boolean } | null>(null)
  const isAllHere = files.every(({ isLoading }) => !isLoading)

  function headerOf(path: string) {
    let dom = headers.get(path)
    if (!dom) {
      dom = document.createElement('div')
      dom.className = 'cm-diff-header'
      headers.set(path, dom)
    }
    return dom
  }
  for (const { path } of files) headerOf(path)

  const [source] = useState((): Source => {
    const read = new Map<string, { before: string; after: string; isLive: boolean; lines: BufferLine[] }>()
    return {
      headerOf,
      readLines(file) {
        if ('note' in file) return linesOf(file)
        const { path, before, after, live } = file
        const old = read.get(path)
        if (old?.before === before && old.after === after && old.isLive === !!live) return old.lines
        const lines = linesOf(file)
        read.set(path, { before, after, isLive: !!live, lines })
        return lines
      },
    }
  })
  const [undo] = useState(
    () =>
      new UndoAcross(() =>
        (view.current?.state.field(drawn)?.sections ?? []).flatMap(({ file }) => ('live' in file && file.live ? [file.live] : [])),
      ),
  )

  /** Keeps the header of the file at the top in sight, until the next one pushes it out. */
  function stick(editor: EditorView) {
    const sections = editor.state.field(drawn)?.sections ?? []
    const top = editor.scrollDOM.scrollTop
    const { from } = editor.lineBlockAtHeight(top)
    const at = sections.findLastIndex((s) => s.from <= from)
    if (at < 0) return setStuck(null)
    const next = sections[at + 1]
    const room = next ? editor.lineBlockAt(next.from).top - top : HEADER
    const shift = Math.min(0, Math.round(room) - HEADER)
    const { path } = sections[at].file
    setStuck((old) => (old?.path === path && old.shift === shift ? old : { path, shift }))
  }
  const scrolled = useEffectEvent(stick)

  /** Scrolls to the row that was at the top. */
  function goBack(editor: EditorView) {
    const sections = editor.state.field(drawn)?.sections ?? []
    const top = back.current && posOf(sections, back.current.view.top)
    if (top === null) return
    if (sections.some(({ from }) => from === top)) {
      editor.scrollDOM.scrollTop = editor.lineBlockAt(top).top
      return
    }
    const now = editor.coordsAtPos(top)?.top
    if (now !== undefined && Math.abs(now - editor.scrollDOM.getBoundingClientRect().top - HEADER) < 2) return
    editor.dispatch({ effects: EditorView.scrollIntoView(top, { y: 'start', yMargin: 0 }) })
  }

  /** Puts back what can be, now that more files are there. */
  function restore(editor: EditorView) {
    const left = back.current
    if (!left) return
    const { sections } = editor.state.field(drawn)!
    const came = sections.filter((section) => {
      const document = 'document' in section.file && section.file.document
      if (!document || left.came.has(document)) return false
      left.came.add(document)
      return true
    })
    const selection = left.isPlaced || !isHeld.current ? null : selectionOf(left.view, (point) => posOf(sections, point))
    // Files that are still loading can have more of it.
    if (selection && isAllHere) left.isPlaced = true
    const effects = foldAsLeft(editor.state, left.view, came)
    if (selection || effects.length > 0) editor.dispatch({ selection: selection ?? undefined, effects })
  }

  function reveal(editor: EditorView) {
    if (isHeld.current && !jump) return goBack(editor)
    const section = isHeld.current && editor.state.field(drawn)?.sections.find((s) => s.file.path === jump?.path)
    // Not the editor's own `scrollIntoView`, which goes to the text, past what is below the header.
    if (section) editor.scrollDOM.scrollTop = editor.lineBlockAt(section.from).top
  }

  const jumped = useEffectEvent(reveal)

  /** Makes what was typed in the files' shared texts. */
  const save = useEffectEvent((editor: EditorView, all: Typed[]) => {
    const { sections } = editor.state.field(drawn)!
    const changed = all.flatMap(({ path, edits }) => {
      const file = sections.find((s) => s.file.path === path)?.file
      return file && 'live' in file && file.live ? [{ text: file.live, edits }] : []
    })
    const cm = getCM(editor)
    const make = () => {
      for (const { text, edits } of changed) {
        text.doc!.transact(() => {
          for (const { at, remove, insert } of edits) {
            if (remove > 0) text.delete(at, remove)
            if (insert) text.insert(at, insert)
          }
        })
      }
    }
    undo.edit(changed.map(({ text }) => text), make, cm ? commandOf(cm) : undefined)
    onEdit?.(all.map(({ path }) => path))
  })

  /** Compares the files again after typing. */
  function settle(editor: EditorView) {
    if (view.current !== editor || editor.composing || !editor.state.field(drawn)?.isTyped) return
    const { sections } = editor.state.field(drawn)!
    editor.dispatch(redraw(editor.state, sections.map((s) => latest(s.file)), source, (pos) => placeAt(sections, pos)))
  }

  /** Someone else changed a file, or an edit was undone. */
  function changed(editor: EditorView, text: Y.Text, isUndo: boolean) {
    const { sections } = editor.state.field(drawn)!
    const section = sections.find(({ file }) => 'live' in file && file.live === text)
    const now = text.toString()
    if (!section || section.source === undefined || section.source === now) return
    const files = sections.map((s) => latest(s.file))
    const { at, insert } = editBetween(section.source, now)
    const place = { path: section.file.path, offset: vimKeys ? at : at + insert.length }
    const move = isUndo ? () => place : follow(sections, files)
    editor.dispatch({ ...redraw(editor.state, files, source, move, isUndo ? EditorSelection.single(0) : undefined), scrollIntoView: isUndo })
  }
  const textChanged = useEffectEvent((event: Y.YTextEvent) => {
    if (!view.current) return
    const isUndo = event.transaction.origin instanceof Y.UndoManager
    changed(view.current, event.target, isUndo)
    const file = isUndo && files.find((f) => 'live' in f && f.live === event.target)
    if (file) onEdit?.([file.path])
  })
  useEffect(() => {
    const texts = files.flatMap((file) => ('live' in file && file.live ? [file.live] : []))
    for (const text of texts) text.observe(textChanged)
    return () => {
      for (const text of texts) text.unobserve(textChanged)
    }
  }, [files])

  const extensions = useEffectEvent((): Extension => [
    openAtTop,
    EditorView.scrollMargins.of(() => ({ top: HEADER })),
    vimMode.of(vimKeys ? vim() : []),
    keyRepeat,
    sharedUndo(undo),
    drawn,
    editing,
    hints,
    typstData,
    escapes,
    closeBrackets(),
    numbers,
    folding,
    showMatches,
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorState.allowMultipleSelections.of(true),
    keymap.of([{ key: 'Ctrl-g', run: goToLine }, ...closeBracketsKeymap, ...defaultKeys, ...matchKeymap, ...searchKeys, ...foldKeymap, indentWithTab]),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': label }),
    codeTheme,
    look,
    EditorView.domEventObservers({ compositionend: (_, editor) => void setTimeout(() => settle(editor), 100) }),
    EditorView.updateListener.of((update) => {
      for (const { effects } of update.transactions) for (const effect of effects) if (effect.is(typed)) save(update.view, effect.value)
      // Vim goes on to move the cursor by the lines as it left them, so not before it is done.
      if (update.docChanged) queueMicrotask(() => settle(update.view))
      if (!update.geometryChanged) return
      const { dom } = update.view
      dom.style.setProperty('--numbers', `${dom.querySelector<HTMLElement>('.cm-gutters')?.offsetWidth ?? 0}px`)
      queueMicrotask(() => {
        if (view.current !== update.view) return
        jumped(update.view)
        scrolled(update.view)
      })
    }),
  ])

  useEffect(() => {
    const jumps = new Jumps()
    const editor = new EditorView({ parent: parent.current!, state: EditorState.create({ extensions: [jumps.extension, extensions()] }) })
    jumps.follow(editor, '')
    view.current = editor
    const onScroll = () => scrolled(editor)
    editor.scrollDOM.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      view.current = null
      editor.destroy()
    }
  }, [])

  const modeChanged = useEffectEvent((mode: string) => onVimMode?.(mode))
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    if (!!getCM(editor) !== vimKeys) editor.dispatch({ effects: vimMode.reconfigure(vimKeys ? vim() : []) })
    watchVim(editor, (mode) => modeChanged(mode))
  }, [vimKeys, vimMode])

  const start = useEffectEvent(() => {
    const left = savedView?.view()
    back.current = left?.kind === 'left' ? { view: left, came: new Set(), isPlaced: !!jump } : null
    isHeld.current = true
    // Until everything is there it isn't as it was left, unless the person already moved.
    return savedView?.follow(() => (view.current && (isAllHere || !isHeld.current) ? viewOf(view.current) : null))
  })
  // Its cleanup comes while the editor is still on the page, and the other effects' may not.
  useLayoutEffect(() => start(), [savedView])

  const show = useEffectEvent((editor: EditorView) => {
    const old = editor.state.field(drawn)?.sections ?? []
    const shown = files.map((file) => (collapsed.has(file.path) ? { path: file.path, note: '' } : latest(file)))
    editor.dispatch(redraw(editor.state, shown, source, follow(old, shown)))
    restore(editor)
    reveal(editor)
    stick(editor)
  })
  useEffect(() => {
    if (view.current) show(view.current)
  }, [files, collapsed])

  useEffect(() => {
    if (!jump) return
    isHeld.current = true
    if (back.current) back.current.isPlaced = true
    if (view.current) jumped(view.current)
  }, [jump])
  // What is below a header can grow at any time, as when an image loads.
  useEffect(() => {
    const observer = new ResizeObserver(() => view.current?.requestMeasure())
    for (const { path } of files) observer.observe(headers.get(path)!)
    return () => observer.disconnect()
  }, [files, headers])
  // Files above may still be loading; stay at the file until the person moves.
  const letGo = () => {
    isHeld.current = false
  }

  const top = stuck && files.find((f) => f.path === stuck.path)
  const row = (file: BufferFile) => <div {...stylex.props(styles.header)}>{header(file)}</div>
  return (
    <div onWheel={letGo} onTouchMove={letGo} onPointerDown={letGo} onKeyDown={letGo} {...stylex.props(styles.root)}>
      <div ref={parent} {...stylex.props(styles.editor)} />
      {top && (
        <div inert={stuck.shift < 0} style={{ transform: `translateY(${stuck.shift}px)` }} {...stylex.props(styles.stuck)}>
          {row(top)}
        </div>
      )}
      {files.map((file) =>
        createPortal(
          <>
            <div {...stylex.props(file === top && styles.covered)}>{row(file)}</div>
            {!collapsed.has(file.path) && below?.(file)}
          </>,
          headers.get(file.path)!,
          file.path,
        ),
      )}
    </div>
  )
}
