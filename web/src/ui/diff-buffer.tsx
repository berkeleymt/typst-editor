import { cursorLineDown, cursorLineUp, indentWithTab } from '@codemirror/commands'
import { codeFolding, ensureSyntaxTree, foldable, foldedRanges, foldGutter, getIndentation, IndentContext, indentService, indentUnit, unfoldEffect } from '@codemirror/language'
import { nextDiagnostic } from '@codemirror/lint'
import { search, SearchQuery, setSearchQuery } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, Facet, type Extension, Prec, type Range, RangeSetBuilder, StateField, Text } from '@codemirror/state'
import { type Command, Decoration, EditorView, getDialog, gutter, GutterMarker, gutterLineClass, highlightActiveLineGutter, keymap, showDialog, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view'
import { type Tree, TreeFragment } from '@lezer/common'
import { highlightTree } from '@lezer/highlight'
import { getCM, Vim, vim } from '@replit/codemirror-vim'
import * as stylex from '@stylexjs/stylex'
import { type ReactNode, type Ref, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import * as Y from 'yjs'

import { closedIn, closestPlace, editBetween, endOf, gapsOf, isEdge, placeAt, positionOf, type Section, sectionsBetween, type ShownChange, shownLines, withoutChange } from '@/lib/buffer-edit'
import { colleagues, type User } from '@/lib/colleagues'
import { commandOf } from '@/lib/cursors'
import { type BufferFile, type BufferLine, type FrozenText, liveTextOf } from '@/lib/diff-buffer'
import { editorSetup } from '@/lib/editor-setup'
import { Jumps } from '@/lib/jumps'
import { type FileMark, fileMarks, offsetOf, type Place, popupsInside, showMarks } from '@/lib/marks'
import { copying, editing, editsOf, foldAsLeft, foldedTextIn, foldsIn, isInClosed, isOneFile as isOneFileFacet, liveTexts, pointAt, posOf, save, sectionsIn, settle, showChanged, showFiles, showMatches, typstData } from '@/lib/multibuffer'
import { hints, readOnlyText } from '@/lib/read-only'
import type { SavedView } from '@/lib/tabs'
import { type Typed, typed } from '@/lib/redrawn'
import { lineEndingInText, typstSyntax } from '@/lib/typst-syntax'
import { type FileAt, fileAt, fileFolds, typstFolding } from '@/lib/typst-folding'
import { cursorSteps, sharedUndo, UndoAcross } from '@/lib/undo'
import { foldLeft, isSameText, type Left, rowAtTop, type Point, selectionOf, selectionsLeft, type View } from '@/lib/view'
import { beforeVim, numbering, recordKey } from '@/lib/vim'
import { bars, changes, hiddenBar, type TakeBack, toggleAtBar } from './changes'
import { conflicts, type Keep, settleAt } from './conflicts'
import { codeColors, codeTheme } from './code-theme'
import { BESIDE, type FileLink, FileRow, FOLDS, NUMBERS, ROW_SPACE } from './file-row'
import { keyRepeat, watchKeyRepeat } from './key-repeat'
import { color, font, text } from './tokens.stylex'

/** Set for a tab that lists files, where the row of the file at the top stays in sight. */
const isList = Facet.define<boolean, boolean>({ combine: ([is]) => !!is })
const GAP = 22
/** How many more lines a gap shows on each side at a time. */
const MORE = 10

const styles = stylex.create({
  root: { position: 'relative', height: '100%', minHeight: 0, overflow: 'hidden' },
  editor: { height: '100%' },
  // In what scrolls, to be as wide as the rows in the text, but taking up no room there. Over the cursors, which are at 150.
  stuck: { position: 'sticky', top: 0, zIndex: 200, flexShrink: 0, width: '100%', height: 0, marginInlineStart: '-100%' },
  covered: { visibility: 'hidden' },
})

class NumberMarker extends GutterMarker {
  readonly number: number
  readonly hidden: GutterMarker | null
  constructor(number: number, hidden: GutterMarker | null) {
    super()
    this.number = number
    this.hidden = hidden
  }
  eq(other: NumberMarker) {
    return other.number === this.number && !other.hidden === !this.hidden
  }
  toDOM(view: EditorView) {
    if (!this.hidden) return document.createTextNode(String(this.number))
    const dom = document.createElement('span')
    dom.append(String(this.number), this.hidden.toDOM!(view))
    return dom
  }
}

class RowClass extends GutterMarker {
  readonly elementClass: string
  constructor(elementClass: string) {
    super()
    this.elementClass = elementClass
  }
}
const rowClasses = { added: new RowClass('cm-diff-added'), removed: new RowClass('cm-diff-removed'), file: new RowClass('cm-diff-fileNumber') }

/** Where React draws a file's row; the same element for as long as the file is there. */
class RowWidget extends WidgetType {
  readonly dom: HTMLElement
  constructor(dom: HTMLElement) {
    super()
    this.dom = dom
  }
  eq(other: RowWidget) {
    return other.dom === this.dom
  }
  toDOM() {
    return this.dom
  }
  ignoreEvent() {
    return true
  }
}

/** The line that starts at each position. */
const rows = StateField.define<Map<number, BufferLine>>({
  create: () => new Map(),
  update: (old, { startState, state }) => (state.field(sectionsIn) === startState.field(sectionsIn) ? old : rowsOf(state.field(sectionsIn))),
  provide: (field) => gutterLineClass.compute([field], (state) => gutterRows(state.field(field))),
})

function rowsOf(sections: Section[]) {
  const rows = new Map<number, BufferLine>()
  for (const { lines, from } of sections) {
    let pos = from
    for (const line of lines) {
      rows.set(pos, line)
      pos += line.text.length + 1
    }
  }
  return rows
}

function gutterRows(rows: Map<number, BufferLine>) {
  const builder = new RangeSetBuilder<GutterMarker>()
  for (const [from, line] of rows) {
    const { kind } = line
    if (isMarked(line) && (kind === 'added' || kind === 'removed' || kind === 'file')) builder.add(from, from, rowClasses[kind])
  }
  return builder.finish()
}

const trees = new WeakMap<object, { text: string; tree: Tree }>()

/** The syntax of a Typst text. `of` is what has the text, to go on from what was read of it before. */
function treeOf(of: object, text: string): Tree {
  const known = trees.get(of)
  if (known?.text === text) return known.tree
  let fragments: readonly TreeFragment[] = []
  if (known) {
    const { at, remove, insert } = editBetween(known.text, text)
    fragments = TreeFragment.applyChanges(TreeFragment.addTree(known.tree), [{ fromA: at, toA: at + remove, fromB: at, toB: at + insert.length }])
  }
  const tree = typstSyntax.parser.parse(text, fragments)
  trees.set(of, { text, tree })
  return tree
}

/** The syntax of a file's text now, or of its old one. */
const syntaxOf = ({ file, source }: Section, side: 'now' | 'before') =>
  side === 'before' ? ('before' in file ? treeOf(file.before, file.before.text) : null) : 'now' in file && source ? treeOf(liveTextOf(file) ?? file.now, source.text) : null

/** Whether a line looks changed: that of a closed change only has a bar beside it. */
const isMarked = ({ change }: BufferLine) => !change || change.isOpen

const lineLooks = {
  added: Decoration.line({ class: 'cm-diff-added' }),
  removed: Decoration.line({ class: 'cm-diff-removed' }),
  note: Decoration.line({ class: 'cm-diff-note' }),
  file: Decoration.line({ class: 'cm-diff-file' }),
}
const word = Decoration.mark({ class: 'cm-diff-word' })

/** Colors what is on screen of one side of a file by all of its text, so that neither a removed line nor one that isn't shown changes how the ones after it look. */
function colorSide(section: Section, side: 'now' | 'before', from: number, to: number, add: (from: number, to: number, value: Decoration) => void) {
  const shown = shownLines(section, side).filter((line) => line.from <= to && line.from + line.length >= from)
  const tree = shown.length > 0 && syntaxOf(section, side)
  if (!tree) return
  let i = 0
  const last = shown.at(-1)!
  highlightTree(tree, codeColors, (start, end, cls) => {
    while (i + 1 < shown.length && shown[i + 1].at <= start) i++
    for (let j = i; j < shown.length && shown[j].at < end; j++) {
      const { at, from, length } = shown[j]
      const [a, b] = [Math.max(start, at), Math.min(end, at + length)]
      if (a < b) add(from + a - at, from + b - at, Decoration.mark({ class: cls }))
    }
  }, shown[0].at, last.at + last.length)
}

const coloring = ViewPlugin.define(
  (view) => ({
    looks: looksOnScreen(view),
    update({ view, startState, state, viewportChanged }: ViewUpdate) {
      if (viewportChanged || startState.field(sectionsIn) !== state.field(sectionsIn)) this.looks = looksOnScreen(view)
    },
  }),
  { decorations: ({ looks }) => looks },
)

/** The changed words and colors. */
function looksOnScreen({ state, visibleRanges }: EditorView) {
  const all: Range<Decoration>[] = []
  for (const visible of visibleRanges) {
    const add = (from: number, to: number, value: Decoration) => {
      const [a, b] = [Math.max(from, visible.from), Math.min(to, visible.to)]
      if (a < b) all.push(value.range(a, b))
    }
    for (let pos = visible.from; pos <= visible.to; ) {
      const line = state.doc.lineAt(pos)
      const row = state.field(rows).get(line.from)
      if (row && isMarked(row)) for (const { from, to } of row.words) add(line.from + from, line.from + to, word)
      pos = line.to + 1
    }
    for (const section of sectionsBetween(state.field(sectionsIn), visible.from, visible.to)) {
      if (section.isClosed || !section.file.path.endsWith('.typ')) continue
      colorSide(section, 'now', visible.from, visible.to, add)
      colorSide(section, 'before', visible.from, visible.to, add)
    }
  }
  return Decoration.set(all, true)
}

/** Indents by the text of the file, as lines around it can be from another one or removed. */
const typstIndent = indentService.of((context, pos) => {
  const { state, simulatedBreak } = context
  const sections = state.field(sectionsIn)
  const place = placeAt(sections, pos)
  if (!place?.path.endsWith('.typ')) return undefined
  const simulateBreak = simulatedBreak === null ? undefined : placeAt(sections, simulatedBreak)?.offset
  // As when Enter puts a bracket on a line of its own.
  const simulateDoubleBreak = simulatedBreak === pos && context.textAfterPos(pos) === ''
  const file = EditorState.create({ doc: textOfFile(sections, place.path), extensions: [typstSyntax, indentUnit.of(state.facet(indentUnit)), EditorState.tabSize.of(state.tabSize)] })
  ensureSyntaxTree(file, place.offset, 100)
  return getIndentation(new IndentContext(file, { simulateBreak, simulateDoubleBreak }), place.offset)
})

/** Lines that aren't of any file's text. */
const notText = new Set<BufferLine['kind'] | undefined>(['note', 'file'])
const match = Decoration.mark({ class: 'cm-diff-match' })

/** Marks what `find` finds in each line on screen. */
const marking = (find: (line: string) => { from: number; to: number }[]) => {
  const matchesOnScreen = ({ state, visibleRanges }: EditorView) => {
    const builder = new RangeSetBuilder<Decoration>()
    let last = -1
    for (const { from, to } of visibleRanges) {
      for (let pos = from; pos <= to; ) {
        const line = state.doc.lineAt(pos)
        if (line.from > last && !notText.has(state.field(rows).get(line.from)?.kind)) for (const { from, to } of find(line.text)) builder.add(line.from + from, line.from + to, match)
        last = line.from
        pos = line.to + 1
      }
    }
    return builder.finish()
  }
  return ViewPlugin.define(
    (view) => ({
      matches: matchesOnScreen(view),
      update({ view, docChanged, viewportChanged }: ViewUpdate) {
        if (docChanged || viewportChanged) this.matches = matchesOnScreen(view)
      },
    }),
    { decorations: ({ matches }) => matches },
  )
}

/** Stands where lines aren't shown. */
class GapWidget extends WidgetType {
  readonly path: string
  readonly index: number
  readonly showMore: (path: string, index: number) => void
  constructor(path: string, index: number, showMore: (path: string, index: number) => void) {
    super()
    this.path = path
    this.index = index
    this.showMore = showMore
  }
  eq({ path, index }: GapWidget) {
    return path === this.path && index === this.index
  }
  toDOM() {
    const button = document.createElement('button')
    button.className = 'cm-diff-gap'
    button.textContent = 'Show more lines'
    button.onclick = () => this.showMore(this.path, this.index)
    return button
  }
  get estimatedHeight() {
    return GAP
  }
  ignoreEvent() {
    return true
  }
}

/** Draws the files with their rows. */
const drawing = (rowOf: ((path: string, isClosed?: boolean) => HTMLElement) | null, showMore: (path: string, gap: number) => void) =>
  EditorView.decorations.compute([sectionsIn], (state) => {
    const all: Range<Decoration>[] = []
    for (const section of state.field(sectionsIn)) {
      const widget = rowOf && new RowWidget(rowOf(section.file.path, section.isClosed))
      if (widget) all.push(section.isClosed ? Decoration.widget({ widget, side: 1 }).range(section.from) : Decoration.widget({ widget, block: true, side: -2 }).range(section.from))
      for (const { index, pos, isBelow } of gapsOf(section)) all.push(Decoration.widget({ widget: new GapWidget(section.file.path, index, showMore), block: true, side: isBelow ? 1 : -1 }).range(pos))
      let pos = section.from
      for (const line of section.lines) {
        const { kind, text } = line
        if (kind !== 'same' && isMarked(line)) all.push(lineLooks[kind].range(pos))
        pos += text.length + 1
      }
    }
    return Decoration.set(all, true)
  })

/** Vim opens a line above by going to the end of the one before, which at the top of an excerpt is in another one. */
function openAtTop(view: EditorView, key: string): boolean {
  const cm = getCM(view)
  const state = cm?.state.vim
  if (key !== 'O' || !cm || !state || state.insertMode || state.visualMode) return false
  const { from, to } = view.state.doc.lineAt(view.state.selection.main.head)
  const sections = view.state.field(sectionsIn)
  const { inputState } = state
  if (!inputState.operator && /^\d*$/.test(inputState.keyBuffer.join('')) && isInClosed(view.state, from, to)) {
    inputState.keyBuffer = []
    inputState.prefixRepeat = []
    // For one cursor, as below: Vim would put any others on the lines after this one.
    view.dispatch({ selection: { anchor: from } })
    // Refused, saying why.
    view.dispatch({ changes: { from, insert: '\n' }, userEvent: 'input' })
    // As after `o`, what is typed next is tried here.
    Vim.handleKey(cm, 'i', 'mapping')
    return true
  }
  if (inputState.operator || inputState.keyBuffer.length > 0) return false
  if (view.state.readOnly || from === 0 || !isEdge(sections, from) || !placeAt(sections, from)) return false
  view.dispatch({ changes: { from, insert: '\n' }, selection: { anchor: from }, userEvent: 'input' })
  Vim.handleKey(cm, 'i', 'mapping')
  return true
}

function takeTyped(take: (view: EditorView, key: string) => boolean, view: EditorView, key: string): boolean {
  const vim = getCM(view)?.state.vim
  const isCommand = !!vim && !vim.insertMode
  const isTaken = take(view, key)
  if (isTaken && isCommand) recordKey(key)
  return isTaken
}

/** For keys that are typed, and for those that a macro plays. */
const takeKeys = (take: (view: EditorView, key: string) => boolean) => [
  beforeVim.of(take),
  Prec.highest(
    EditorView.domEventHandlers({
      keydown: (event, view) => !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !(event.shiftKey && event.key.length > 1) && takeTyped(take, view, event.key),
    }),
  ),
]

const isClosedAt = (state: EditorState, at: number) => !!state.field(sectionsIn).findLast(({ from }) => from <= at)?.isClosed
const isOnClosed = (state: EditorState) => isClosedAt(state, state.selection.main.head)

/** Vim's motions within a line. */
const sideways = new Set(['h', 'l', ' ', 'w', 'W', 'b', 'B', 'e', 'E', '0', '^', '$', '|', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Home', 'End'])

const selectedFile = Decoration.line({ class: 'cm-diff-selected' })

/**
 * The row of a closed file is as a closed fold in Vim: one line to go to, with nothing to move through. Enter opens it, and so does going right.
 * Without Vim, where people move through all of the text with the arrows, they go on to the lines beside it. Vim has motions for these keys, so this comes first.
 */
const closedRows = (open: (view: EditorView) => boolean) => [
  EditorView.editorAttributes.compute([sectionsIn, 'selection'], (state): Record<string, string> => (isOnClosed(state) ? { class: 'cm-on-closed-file' } : {})),
  EditorView.decorations.compute([sectionsIn, 'selection'], (state) => {
    const isSelected = ({ from }: Section) => state.selection.ranges.some((range) => !range.empty && range.from <= from && range.to >= from)
    return Decoration.set(state.field(sectionsIn).flatMap((section) => (section.isClosed && isSelected(section) ? selectedFile.range(section.from) : [])))
  }),
  takeKeys((view, key) => {
    if (!isOnClosed(view.state)) return false
    const cm = getCM(view)
    const vim = cm?.state.vim
    const input = vim?.inputState
    const keys = input?.keyBuffer.join('') ?? ''
    const hasCount = /^\d+$/.test(keys) || !!input?.prefixRepeat.length
    const isTextObject = key.length === 1 && /^\d*[ia]$/.test(keys) && !!(input?.operator || vim?.visualMode)
    if (keys && !hasCount && !isTextObject) return false
    const openFile = () => {
      if (!cm || !vim) return open(view)
      // Vim would take the text that comes for what was typed.
      const { insertMode } = vim
      if (insertMode) Vim.handleKey(cm, '<Esc>', 'user')
      // For a macro to have it, as the key itself is only put there outside insert mode.
      for (const key of 'zo') Vim.handleKey(cm, key, insertMode ? 'user' : 'mapping')
      return true
    }
    if (key === 'Enter' && !input?.operator) return !vim?.visualMode && !hasCount && openFile()
    if (!vim || !input || vim.insertMode) {
      if (key === 'ArrowLeft') return cursorLineUp(view)
      return key === 'ArrowRight' && cursorLineDown(view)
    }
    const isJoining = key === 'J' && !vim.visualMode
    if ((!sideways.has(key) && !isTextObject && !isJoining) || (key === '0' && hasCount)) return false
    // Nothing for an operator either, which would take it from the file beside this one.
    const { operator } = input
    Object.assign(input, { keyBuffer: [], prefixRepeat: [], motionRepeat: [], operator: null, operatorArgs: null, registerName: undefined })
    if (!operator && !vim.visualMode && (key === 'l' || key === 'ArrowRight')) openFile()
    return true
  }),
]

/** Finding leaves out the characters that closed files are. */
const findInText: Extension = [
  search(),
  EditorState.transactionExtender.of(({ effects }) => {
    const query = effects.findLast((effect) => effect.is(setSearchQuery))?.value
    if (!query) return null
    const inText = new SearchQuery({ ...query, test: (_, state, from, to) => !isInClosed(state, from, to) })
    // The Vim extension marks its own queries, and stops highlighting at one without the mark.
    return { effects: setSearchQuery.of(Object.assign(inText, 'forVim' in query && { forVim: query.forVim })) }
  }),
]

/** Folds from beside the text, taking the cursor out of what is folded first, as a fold opens around a cursor that is put in it. */
const foldArrows = foldGutter({
  domEventHandlers: {
    click(view, { from, to }) {
      const range = foldable(view.state, from, to)
      const { head } = view.state.selection.main
      if (range && head > range.from && head <= range.to) view.dispatch({ selection: { anchor: from } })
      return false
    },
  },
})

/** How high a file's row is. */
const rowHeight = (editor: EditorView) => editor.defaultLineHeight + ROW_SPACE
/** How much of the top a file's row covers. */
const topHeight = (editor: EditorView) => (editor.state.facet(isList) ? rowHeight(editor) : 0)
/** How far from the top the cursor stays. The row of the file before a closed one covers only what is above the closed one's row. */
function cursorMargin(editor: EditorView) {
  const { head } = editor.state.selection.main
  const height = topHeight(editor)
  if (!editor.state.field(sectionsIn).some(({ from, isClosed }) => isClosed && from === head)) return height
  return Math.min(Math.max(editor.lineBlockAt(head).top - editor.scrollDOM.scrollTop, 0), height)
}

/** For a tab that lists files. There is enough below for the last file's row to stay at the top when the file is closed from there. */
const listLook = EditorView.theme({ '.cm-content': { paddingBlock: '0 var(--below)' } })

const look = EditorView.theme({
  // As wide when everything fits.
  '.cm-scroller': { scrollbarGutter: 'stable' },
  '.cm-foldGutter': { width: `${FOLDS}px` },
  // Rows of files go edge to edge, over the line numbers.
  // A whole number of stripes to a line, so they run on evenly from one removed line to the next.
  '.cm-content, .cm-gutters': { lineHeight: 'round(1.65em, 2px)' },
  '.cm-gutters': { zIndex: '1' },
  '.cm-diff-header': { position: 'relative', zIndex: '2', marginLeft: `-${BESIDE}px` },
  '.cm-diff-gap': {
    position: 'relative',
    zIndex: '2',
    display: 'block',
    width: `calc(100% + ${BESIDE}px)`,
    height: `${GAP}px`,
    marginLeft: `-${BESIDE}px`,
    paddingLeft: `${BESIDE + 6}px`,
    textAlign: 'left',
    backgroundColor: color.strip,
    color: color.ink3,
    fontFamily: font.ui,
    fontSize: text.small,
    lineHeight: '1',
    cursor: 'pointer',
  },
  '.cm-diff-match': { backgroundColor: color.warnSoft, borderRadius: '2px' },
  '.cm-diff-gap:hover': { color: color.ink },
  '.cm-diff-numbers': { width: `${NUMBERS}px` },
  '.cm-diff-numbers .cm-gutterElement': { position: 'relative', display: 'flex', justifyContent: 'flex-end', padding: '0 0 0 6px' },
  // Gives way to a longer number, which would be under the bar of a changed line.
  '.cm-diff-numbers .cm-gutterElement::after': { content: '""', flex: '0 1 10px' },
  '.cm-gutterElement.cm-diff-added': { backgroundImage: `linear-gradient(${color.diffAddedNumber}, ${color.diffAddedNumber})`, color: color.diffAdded },
  '.cm-gutterElement.cm-diff-removed': { backgroundImage: `linear-gradient(${color.diffDeletedNumber}, ${color.diffDeletedNumber})`, color: color.diffDeleted },
  // Drawn over the color of the line the cursor is in.
  '.cm-line.cm-diff-added': { backgroundImage: `linear-gradient(${color.diffAddedLine}, ${color.diffAddedLine})` },
  '.cm-line.cm-diff-removed': { backgroundImage: `linear-gradient(${color.diffDeletedLine}, ${color.diffDeletedLine})` },
  '.cm-diff-added .cm-diff-word': { backgroundColor: color.diffAddedWord },
  '.cm-diff-removed .cm-diff-word': { backgroundColor: color.diffDeletedWord },
  '.cm-line.cm-diff-note': { color: color.ink3, fontFamily: font.ui },
  // In front of the line numbers.
  '.cm-line.cm-diff-file': { position: 'relative', zIndex: '2', paddingBlock: `${ROW_SPACE / 2}px`, backgroundColor: 'transparent' },
  '.cm-gutterElement.cm-diff-fileNumber': { backgroundColor: 'transparent' },
  '.cm-diff-file.cm-activeLine': { '--current': '1' },
  '&.cm-focused .cm-diff-file.cm-activeLine': { '--keys': 'visible', '--edge': color.accent },
  '.cm-diff-selected': { '--picked': color.accentSoft },
  // The row's border is the cursor there.
  '&.cm-on-closed-file :is(.cm-cursor-primary, .cm-fat-cursor)': { visibility: 'hidden' },
  '.cm-foldPlaceholder': { margin: '0', padding: '0 6px', fontFamily: font.ui, fontSize: text.small, cursor: 'pointer' },
})

/** Several cursors as places in the files' texts. */
const cursorPlaces = {
  save: (state: EditorState, { ranges, mainIndex }: EditorSelection) => {
    const at = (pos: number) => pointAt(state.field(sectionsIn), pos)
    return { ranges: ranges.map(({ anchor, head }) => ({ anchor: at(anchor), head: at(head) })), mainIndex }
  },
  find: (state: EditorState, { ranges, mainIndex }: { ranges: { anchor: Point; head: Point }[]; mainIndex: number }) => {
    const found = ranges.flatMap(({ anchor, head }, i) => {
      const [a, h] = [anchor, head].map((point) => posOf(state.field(sectionsIn), point))
      return a === null || h === null ? [] : [{ range: EditorSelection.range(a, h), isMain: i === mainIndex }]
    })
    return found.length > 0 ? EditorSelection.create(found.map(({ range }) => range), Math.max(found.findIndex(({ isMain }) => isMain), 0)) : null
  },
}

const typstFiles = new WeakMap<Section, FileAt>()

/** The Typst file at a place, with the syntax of its text now, or of its old text if it was deleted. */
function typstAt(state: EditorState, at: number): FileAt | null {
  const section = state.field(sectionsIn).findLast(({ from }) => from <= at)
  if (!section?.source || !section.file.path.endsWith('.typ')) return null
  const known = typstFiles.get(section)
  if (known) return known
  const old = section.file.kind === 'deleted' ? section.file.before.text : null
  const shown = shownLines(section, old === null ? 'now' : 'before')
  const file = {
    end: endOf(section),
    tree: syntaxOf(section, old === null ? 'now' : 'before')!,
    offsetOf: (pos: number) => {
      const line = shown.find(({ from, length }) => from <= pos && pos <= from + length)
      return line ? line.at + pos - line.from : null
    },
  }
  typstFiles.set(section, file)
  return file
}

const folding = codeFolding({
  preparePlaceholder(state, { from, to }) {
    const [first, last] = [state.doc.lineAt(from), state.doc.lineAt(to)]
    // Under a heading, which stays in sight.
    if (from > first.from) return `${last.number - first.number} lines`
    return `${last.number - first.number + 1} unchanged lines`
  },
  placeholderDOM(_, onclick, text: string) {
    const button = document.createElement('button')
    button.className = 'cm-foldPlaceholder'
    button.textContent = text
    button.onclick = onclick
    return button
  },
})

/** The lines of a file as it is now, or the removed ones when it is deleted, with where each starts in the buffer. */
function numberedRows({ lines, from }: Section) {
  const rows = lines.map(({ kind, number, text }) => {
    const row = { kind, number, from }
    from += text.length + 1
    return row
  }).flatMap(({ number, ...row }) => (number === undefined ? [] : { number, ...row }))
  const current = rows.filter(({ kind }) => kind !== 'removed')
  return current.length > 0 ? current : rows
}

/** The lines with a number of the file `pos` is in. */
function rowsAt(state: EditorState, pos: number) {
  const section = state.field(sectionsIn).findLast(({ from }) => from <= pos)
  return section ? numberedRows(section) : []
}

/** Where the line with this number starts in the file the cursor is in, or the closest one above it that is shown. */
function lineStart(state: EditorState, number: number): number {
  const { head } = state.selection.main
  const lines = rowsAt(state, head)
  return (lines.findLast((line) => line.number <= number) ?? lines[0])?.from ?? head
}

const numbersShown = numbering.of({
  start: lineStart,
  at: (state, pos) => rowsAt(state, pos).findLast(({ from }) => from <= pos)?.number,
  missing: (state, from, to) => {
    const shown = new Set(rowsAt(state, state.selection.main.head).map(({ number }) => number))
    let next = from
    while (next <= to && shown.has(next)) next++
    return next <= to ? next : undefined
  },
})

/** By the numbers shown, which are those of the file the cursor is in. Also takes `+3`, `12:5` and `50%`. */
export const goToLine: Command = (view) => {
  const open = getDialog(view, 'cm-goto-line')?.dom.querySelector('input')
  if (open) {
    open.select()
    return true
  }
  const lineAtCursor = () => {
    const { doc, selection } = view.state
    return view.state.field(rows).get(doc.lineAt(selection.main.head).from)?.number ?? 1
  }
  const { close, result } = showDialog(view, {
    class: 'cm-goto-line',
    label: view.state.phrase('Go to line'),
    input: { type: 'text', name: 'line', value: String(lineAtCursor()) },
    focus: true,
    submitLabel: view.state.phrase('go'),
  })
  void result.then((form) => {
    const typed = form ? new FormData(form).get('line')!.toString().trim() : ''
    const asked = typed && /^([+-]?)(\d*)(?::(\d+))?(%?)$/.exec(typed)
    const { doc, selection } = view.state
    const here = doc.lineAt(selection.main.head).from
    const section = view.state.field(sectionsIn).findLast(({ from }) => from <= here)
    const lines = section ? numberedRows(section) : []
    if (!asked || lines.length === 0) view.dispatch({ effects: close })
    else {
      const [, sign, count, column, percent] = asked
      const isFromHere = sign !== '' || count === ''
      // From a removed line, the lines around it count.
      const first = sign === '-' ? (lines.find(({ from }) => from >= here)?.number ?? lines.at(-1)!.number + 1) : isFromHere ? (lines.findLast(({ from }) => from <= here)?.number ?? 0) : 0
      const total = Math.max(lines.at(-1)!.number, section?.source?.text.split('\n').length ?? 0)
      const offset = Number(count) * (sign === '-' ? -1 : 1)
      const start = lineStart(view.state, percent ? Math.round(first + (total * offset) / 100) : first + offset)
      const anchor = Math.min(start + Math.max(0, Number(column ?? 1) - 1), doc.lineAt(start).to)
      const unfold = foldsIn(view.state, anchor, anchor).map((fold) => unfoldEffect.of(fold))
      view.dispatch({ effects: [close, ...unfold, EditorView.scrollIntoView(anchor, { y: 'center' })], selection: { anchor }, userEvent: 'select' })
    }
    view.focus()
  })
  return true
}

/** Whether lines are counted from the cursor, for vim's `5j`. */
const isRelative = Facet.define<boolean, boolean>({ combine: ([is]) => !!is })
const cursorLine = ({ doc, selection }: EditorState) => doc.lineAt(selection.main.head).number

/** Like CodeMirror's own, which leaves a fold closed when the mark ends where the fold does. */
const nextMark: Command = (view) => {
  if (!nextDiagnostic(view)) return false
  const { from, to } = view.state.selection.main
  const folds = foldsIn(view.state, from, to).filter((fold) => fold.from < to && fold.to > from)
  if (folds.length > 0) view.dispatch({ effects: [...folds.map((fold) => unfoldEffect.of(fold)), EditorView.scrollIntoView(to)] })
  return true
}

const numbers = gutter({
  class: 'cm-diff-numbers',
  markers: ({ state }) => state.field(bars),
  domEventHandlers: {
    mousedown(view, line, event) {
      const bar = event.target instanceof Element && event.target.closest('.cm-change')
      if (!bar || !toggleAtBar(view, line, bar)) return false
      event.preventDefault()
      return true
    },
  },
  lineMarker(view, block) {
    const { from } = block
    const line = view.state.field(rows).get(from)
    if (line?.number === undefined) return null
    const { state } = view
    const away = state.facet(isRelative) ? Math.abs(state.doc.lineAt(from).number - cursorLine(state)) : 0
    return new NumberMarker(away || line.number, hiddenBar(view, block))
  },
  lineMarkerChange: ({ startState, state }) =>
    startState.field(rows) !== state.field(rows) || foldedRanges(startState) !== foldedRanges(state) || startState.facet(isRelative) !== state.facet(isRelative) || (state.facet(isRelative) && cursorLine(startState) !== cursorLine(state)),
})

/** What is folded in an open file, to fold it again. */
function foldsLeftIn(state: EditorState, section: Section): Left['folds'] {
  const text = foldedTextIn(section)
  if (!text) return []
  const sections = state.field(sectionsIn)
  return [{ text: text.id, folds: foldsIn(state, section.from, endOf(section)).map(({ from, to }) => foldLeft(from, to, (pos, side) => pointAt(sections, pos, side))) }]
}

/** `waiting` is what to fold in files that are closed. */
function viewOf(editor: EditorView, waiting: Left['folds']): View | null {
  const { state } = editor
  const sections = state.field(sectionsIn)
  if (sections.length === 0) return null
  const { scrollTop } = editor.scrollDOM
  const first = editor.lineBlockAtHeight(scrollTop)
  const row = rowAtTop(editor, topHeight(editor))
  // A file's first line can have more rows, which are places in its text.
  const isAbove = sections.some(({ from, isClosed }) => from === first.from && (isClosed || row <= first.from))
  return {
    kind: 'left',
    ...selectionsLeft(state, (pos, side) => pointAt(sections, pos, side)),
    top: pointAt(sections, isAbove ? first.from : row),
    above: isAbove ? scrollTop - first.top : undefined,
    folds: [...sections.flatMap((section) => foldsLeftIn(state, section)), ...waiting],
    files: sections.map(({ file, isClosed }) => ({ path: file.path, isClosed: !!isClosed })),
  }
}

type Props = {
  label: string
  /** Brings a file into view; a new object each time, even for the same file. */
  jump?: { path: string }
  /** How this was left, which it goes back to unless there is a `jump`. */
  savedView?: SavedView
  vimKeys?: boolean
  relativeNumbers?: boolean
  /** Where vim's Ctrl+O goes, and what it calls this. Leave out to keep it in here. */
  jumps?: { list: Jumps; key: string; tab?: string }
  onVimMode?: (mode: string) => void
  /** The files that are closed at first. A new object closes them again. Leave out to have them as they were left. */
  closedAtFirst?: ReadonlySet<string>
  /** Buttons in a file's row. */
  actions?: (file: BufferFile) => ReactNode
  /** Reads a file that is open; draws nothing itself. */
  read?: (path: string) => ReactNode
  /** Puts the cursor here in the one file and scrolls to it; a new object each time, even for the same place. */
  goTo?: Place | null
  /** Where the cursor is in the one file. */
  onCursor?: (place: Place) => void
  /** Takes the focus once it is there. */
  autoFocus?: boolean
  /** Shown between an open file's row and its text. */
  below?: (file: BufferFile) => ReactNode
  /** Asks for this many more lines on both sides of a gap in a file, counted from 0 for the one above its first excerpt. */
  onShowMore?: (path: string, gap: number, lines: number) => void
  /** Finds what to mark in a line. */
  find?: (line: string) => { from: number; to: number }[]
  /** Underlined, with their messages on hover. */
  marks?: FileMark[]
  handle?: Ref<DiffBufferHandle>
} & (
  | {
      /** Shows one file, all of it, so the text here is that file's. It has no row and can't be closed, and what changed in it is marked beside it. */
      isOneFile: true
      linkTo?: undefined
    }
  | {
      isOneFile?: false
      /** Opens a file by itself, if there is one. */
      linkTo: (file: BufferFile) => FileLink | null
    }
) & (
  | {
      files: BufferFile[]
      readOnly?: undefined
      onUndo?: undefined
      /** How others see your cursor. */
      user: User
      /** What helps to write in these files. */
      language: Extension
      /** Someone here changed these files. */
      onEdit: (paths: string[]) => void
    }
  | {
      files: BufferFile<FrozenText>[]
      /** Answers someone who tries to type. */
      readOnly: string
      /** Offers to take back single changes. */
      onUndo?: (change: ShownChange) => void
      user?: undefined
      language?: undefined
      onEdit?: undefined
    }
)

/** A file's text as it is now, without removed lines. */
const textOfFile = (sections: Section[], path: string) => Text.of((sections.find(({ file }) => file.path === path)?.source?.text ?? '').split('\n'))

/** Reports vim's mode. Call when vim keys are turned on or off. */
function watchVim(editor: EditorView, onMode: (mode: string) => void) {
  const cm = getCM(editor)
  watchKeyRepeat(editor)
  if (!cm) return
  onMode('normal')
  cm.on('vim-mode-change', ({ mode, subMode }: { mode: string; subMode?: string }) =>
    onMode(subMode === 'linewise' ? 'visual line' : subMode === 'blockwise' ? 'visual block' : mode),
  )
}

const writingWith = (user: User | undefined, language: Extension | undefined): Extension => [language ?? [], user ? colleagues(user) : []]

export type DiffBufferHandle = {
  run: (command: Command) => void
  /** Puts Typst markup on a line of its own: the cursor's if that is blank, else a new one below it and any code around it. */
  insertLine: (line: string) => void
  /** Settles the conflict that starts on this line. */
  settle: (line: number, keep: Keep) => void
  /** Puts this in place of all that `find` finds, as one step to undo. Says how many there were. */
  replaceAll: (insert: string) => number
}

/** Every file's changes as one text to read and edit, with one cursor, selection and search through all of it. A closed file is one line of it. */
export function DiffBuffer({ label, isOneFile = false, goTo, onCursor, autoFocus = false, files, jump, savedView, vimKeys = false, relativeNumbers = false, jumps, readOnly, onUndo, user, language, onEdit, onVimMode, closedAtFirst, linkTo, actions, read: reader, below, onShowMore, find, marks, handle }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const [vimMode] = useState(() => new Compartment())
  const [undoing] = useState(() => new Compartment())
  const [counting] = useState(() => new Compartment())
  const [reading] = useState(() => new Compartment())
  const [writing] = useState(() => new Compartment())
  const [headers] = useState(() => new Map<string, HTMLElement>())
  const [stuck, setStuck] = useState<{ path: string; shift: number; scroller: HTMLElement } | null>(null)
  const isHeld = useRef(false)
  /** How it was left. */
  const back = useRef<{ view: Left; isPlaced: boolean } | null>(null)
  /** What to fold in texts that aren't there: those of closed files, and those still to come. */
  const waiting = useRef<Left['folds']>([])
  const without = (paths: ReadonlySet<string>, path: string | undefined) => (path !== undefined && paths.has(path) ? new Set([...paths].filter((other) => other !== path)) : paths)
  const [closed, setClosed] = useState((): ReadonlySet<string> => {
    const left = savedView?.view()
    const wasClosed = left?.kind === 'left' ? left.files?.filter(({ isClosed }) => isClosed).map(({ path }) => path) : []
    return without(closedAtFirst ?? new Set(wasClosed), jump?.path)
  })
  const [asked, setAsked] = useState({ closedAtFirst, jump })
  if (asked.closedAtFirst !== closedAtFirst || asked.jump !== jump) {
    setAsked({ closedAtFirst, jump })
    setClosed((old) => without((asked.closedAtFirst !== closedAtFirst && closedAtFirst) || old, jump && asked.jump !== jump ? jump.path : undefined))
  }
  /** Files opened with all else unfolded, whose texts are still to come. */
  const unfolding = useRef(new Set<string>())
  const isAllHere = files.every(({ isLoading, path }) => !isLoading || closed.has(path))

  function rowOf(path: string, isClosed = false) {
    const key = `${isClosed ? 'closed' : 'open'} ${path}`
    let dom = headers.get(key)
    if (!dom) {
      dom = document.createElement(isClosed ? 'span' : 'div')
      dom.className = isClosed ? 'cm-diff-info' : 'cm-diff-header'
      headers.set(key, dom)
    }
    return dom
  }

  const [undo] = useState(() => new UndoAcross(() => (view.current ? liveTexts(view.current.state) : [])))

  useImperativeHandle(handle, () => ({
    run: (command) => {
      const editor = view.current
      if (!editor) return
      // First, as a command can put the focus somewhere else.
      editor.focus()
      command(editor)
    },
    settle: (line, keep) => {
      const editor = view.current
      const row = editor?.state.field(sectionsIn).flatMap(numberedRows).find(({ number }) => number === line)
      if (editor && row) settleAt(editor, editor.state.doc.lineAt(row.from).number, keep)
    },
    insertLine: (added) => {
      const editor = view.current
      if (!editor) return
      const sections = editor.state.field(sectionsIn)
      const place = closestPlace(sections, editor.state.selection.main.head)
      if (!place) return
      const doc = textOfFile(sections, place.path)
      const line = lineEndingInText(doc, doc.lineAt(place.offset).number)
      const at = positionOf(sections, { path: place.path, offset: line.to })!
      const insert = line.text.trim() ? `\n${added}` : added
      editor.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true })
      editor.focus()
    },
    replaceAll: (insert) => {
      const editor = view.current
      if (!editor || !find) return 0
      const fixed = files.filter(({ path, canEdit }) => closed.has(path) && !canEdit)
      if (closed.size > fixed.length) fold(new Set(fixed.map(({ path }) => path)))
      const canChange = editor.state.field(sectionsIn).filter(({ file, isClosed }) => file.canEdit && !isClosed)
      const changes = [...rowsOf(canChange)].flatMap(([start, { kind, text }]) => (notText.has(kind) ? [] : find(text).map(({ from, to }) => ({ from: start + from, to: start + to, insert }))))
      // What is typed just before or after is a step of its own.
      undo.stopCapturing()
      if (changes.length > 0) editor.dispatch({ changes, userEvent: 'input.replace.all' })
      undo.stopCapturing()
      return changes.length
    },
  }))

  function draw(editor: EditorView, next: ReadonlySet<string>) {
    const closing = editor.state.field(sectionsIn).filter(({ file, isClosed }) => !isClosed && next.has(file.path))
    waiting.current.push(...closing.flatMap((section) => foldsLeftIn(editor.state, section)))
    editor.dispatch(showFiles(editor.state, files, next))
  }

  /** Closes just these files. The row of the one at `path` stays where it is, or comes into sight. */
  function fold(next: ReadonlySet<string>, path?: string) {
    const editor = view.current
    if (!editor) return
    letGo()
    for (const closing of next) unfolding.current.delete(closing)
    const topOf = () => {
      const section = editor.state.field(sectionsIn).find(({ file }) => file.path === path)
      return section ? editor.lineBlockAt(section.from).top : 0
    }
    const under = Math.max(topOf() - editor.scrollDOM.scrollTop, 0)
    draw(editor, next)
    setClosed(next)
    restore(editor)
    if (path !== undefined) editor.scrollDOM.scrollTop = topOf() - under
    stick(editor)
  }

  /** Closes or opens a file from its row, with the cursor then on it or at the start of its text. */
  function toggle(path: string) {
    const editor = view.current
    const section = editor?.state.field(sectionsIn).find(({ file }) => file.path === path)
    if (!editor || !section) return
    editor.dispatch({ selection: { anchor: section.from }, userEvent: 'select' })
    // First, as an editor at the very top that gets the focus goes back to where it was scrolled before.
    editor.focus()
    fold(section.isClosed ? without(closed, path) : new Set(closed).add(path), path)
  }

  /** Selects from where the cursor was to a file's row. */
  function selectTo(path: string) {
    const editor = view.current
    const section = editor?.state.field(sectionsIn).find(({ file }) => file.path === path)
    if (!editor || !section) return
    const { anchor } = editor.state.selection.main
    editor.dispatch({ selection: { anchor, head: section.from }, userEvent: 'select.pointer' })
    editor.focus()
  }

  const sectionAtCursor = ({ state }: EditorView) => state.field(sectionsIn).findLast(({ from }) => from <= state.selection.main.head)
  const foldFiles = useEffectEvent((what: 'open' | 'close' | 'openAll' | 'closeAll' | 'show', editor: EditorView): boolean => {
    const at = sectionAtCursor(editor)
    if (!at) return false
    const { file, isClosed } = at
    if (what === 'show') linkTo?.(file)?.follow()
    else if (what === 'openAll') {
      waiting.current = []
      fold(new Set(), file.path)
      unfolding.current = new Set(files.filter(({ isLoading }) => isLoading).map(({ path }) => path))
    }
    else if (what === 'closeAll') fold(new Set(files.map(({ path }) => path)), file.path)
    else if (!isClosed !== (what === 'close')) return false
    else toggle(file.path)
    return true
  })

  /** Keeps the row of the open file at the top in sight, until the next one pushes it out. */
  function stick(editor: EditorView) {
    if (isOneFile) return
    const sections = editor.state.field(sectionsIn)
    const top = editor.scrollDOM.scrollTop
    const { from } = editor.lineBlockAtHeight(top)
    const at = sections.findLastIndex((s) => s.from <= from)
    if (at < 0) return setStuck(null)
    if (sections[at].isClosed || editor.lineBlockAt(sections[at].from).top >= top) return setStuck(null)
    const next = sections[at + 1]
    const height = rowHeight(editor)
    const room = next ? editor.lineBlockAt(next.from).top - top : height
    const shift = Math.min(0, Math.round(room - height))
    const { path } = sections[at].file
    setStuck((old) => (old?.path === path && old.shift === shift ? old : { path, shift, scroller: editor.scrollDOM }))
  }
  const scrolled = useEffectEvent(stick)

  /** Scrolls to the row that was at the top. */
  function goBack(editor: EditorView) {
    const sections = editor.state.field(sectionsIn)
    const top = back.current && posOf(sections, back.current.view.top)
    if (top === null) return
    if (sections.some(({ from }) => from === top)) {
      const block = editor.lineBlockAt(top)
      const covered = sections.some(({ from, isClosed }) => isClosed && from === top) ? 0 : topHeight(editor)
      // What is above the text can still be loading, and grow.
      editor.scrollDOM.scrollTop = block.top + Math.min(back.current?.view.above ?? 0, Math.max(0, block.height - covered))
      return
    }
    const now = editor.coordsAtPos(top)?.top
    if (now !== undefined && Math.abs(now - editor.scrollDOM.getBoundingClientRect().top - topHeight(editor)) < 2) return
    editor.dispatch({ effects: EditorView.scrollIntoView(top, { y: 'start', yMargin: 0 }) })
  }

  /** Puts back what can be, now that more files are there. */
  function restore(editor: EditorView) {
    const left = back.current
    const sections = editor.state.field(sectionsIn)
    const isFor = (section: Section, { text }: Left['folds'][number]) => {
      const shown = foldedTextIn(section)
      return !!shown && isSameText(text, shown.id)
    }
    const came = sections.filter((section) => waiting.current.some((folds) => isFor(section, folds)))
    const selection = !left || left.isPlaced || !isHeld.current ? null : selectionOf(left.view, (point) => posOf(sections, point))
    // Files that are still loading can have more of it.
    if (left && selection && isAllHere) left.isPlaced = true
    const effects = foldAsLeft(editor.state, waiting.current, came, selection ?? undefined)
    waiting.current = waiting.current.filter((folds) => !came.some((section) => isFor(section, folds)))
    if (selection || effects.length > 0) editor.dispatch({ selection: selection ?? undefined, effects })
  }

  function reveal(editor: EditorView) {
    if (isHeld.current && !jump) return goBack(editor)
    const section = isHeld.current && editor.state.field(sectionsIn).find((s) => s.file.path === jump?.path)
    // Not the editor's own `scrollIntoView`, which goes to the text, past what is below the header.
    if (section) editor.scrollDOM.scrollTop = editor.lineBlockAt(section.from).top
  }

  const jumped = useEffectEvent(reveal)

  const typedIn = useEffectEvent((editor: EditorView, all: Typed[]) => {
    const cm = getCM(editor)
    save(editor.state, all, undo, cm ? commandOf(cm) : undefined)
    onEdit?.(all.map(({ path }) => path))
  })

  const settled = (editor: EditorView) => {
    const spec = view.current === editor && !editor.composing && settle(editor.state)
    if (spec) editor.dispatch(spec)
  }

  const textChanged = useEffectEvent((event: Y.YTextEvent) => {
    if (!view.current) return
    const isUndo = event.transaction.origin instanceof Y.UndoManager
    const spec = showChanged(view.current.state, event.target, isUndo, vimKeys, editsOf(event.delta))
    if (spec) view.current.dispatch(spec)
    const file = isUndo && files.find((f) => liveTextOf(f) === event.target)
    if (!file) return
    // One undo can open several files before the next render.
    const now = closedIn(view.current.state.field(sectionsIn))
    if (now.has(file.path)) fold(without(now, file.path))
    onEdit?.([file.path])
  })
  useEffect(() => {
    const texts = files.flatMap((file) => liveTextOf(file) ?? [])
    for (const text of texts) text.observe(textChanged)
    return () => {
      for (const text of texts) text.unobserve(textChanged)
    }
  }, [files])

  const cursorMoved = useEffectEvent((state: EditorState) => {
    const sections = state.field(sectionsIn)
    if (!onCursor) return
    const { head } = state.selection.main
    // A removed line has the number it had, as beside it.
    const [section] = sectionsBetween(sections, head, head)
    const removed = section && 'before' in section.file ? shownLines(section, 'before').find((row) => row.from <= head && head <= row.from + row.length) : undefined
    if (section && 'before' in section.file && removed) return onCursor({ line: section.file.before.text.slice(0, removed.at).split('\n').length, column: head - removed.from + 1 })
    const place = closestPlace(sections, head)
    if (!place) return
    const { number, from } = textOfFile(sections, place.path).lineAt(place.offset)
    onCursor({ line: number, column: place.offset - from + 1 })
  })
  const showMore = useEffectEvent((path: string, gap: number) => onShowMore?.(path, gap, MORE))
  const extensions = useEffectEvent((): Extension => [
    takeKeys(openAtTop),
    reading.of(readOnly === undefined ? [] : readOnlyText(readOnly)),
    undoing.of(changes(() => null)),
    isList.of(!isOneFile),
    isOneFileFacet.of(isOneFile),
    EditorView.scrollMargins.of((editor) => ({ top: cursorMargin(editor) })),
    vimMode.of(vimKeys ? vim() : []),
    keyRepeat,
    sharedUndo(undo),
    cursorSteps(undo, cursorPlaces),
    numbersShown,
    typstFolding,
    isOneFile
      ? []
      : [
          fileFolds.of({
            open: (editor) => foldFiles('open', editor),
            close: (editor) => foldFiles('close', editor),
            openAll: () => view.current && foldFiles('openAll', view.current),
            closeAll: () => view.current && foldFiles('closeAll', view.current),
            show: (editor) => foldFiles('show', editor),
          }),
          closedRows((editor) => foldFiles('open', editor)),
        ],
    counting.of(isRelative.of(relativeNumbers)),
    sectionsIn,
    rows,
    drawing(isOneFile ? null : rowOf, (path, gap) => showMore(path, gap)),
    coloring,
    typstData,
    typstIndent,
    fileAt.of(typstAt),
    find ? marking(find) : [],
    editing,
    copying,
    hints,
    // Before the search keys, one of which is Ctrl+G too.
    keymap.of([{ key: 'Ctrl-g', run: goToLine }, { key: 'F8', run: nextMark }]),
    editorSetup,
    numbers,
    highlightActiveLineGutter(),
    foldArrows,
    isOneFile ? [] : [findInText, folding, listLook],
    showMatches,
    conflicts,
    keymap.of([indentWithTab]),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': label }),
    // The earlier of two themes wins.
    look,
    codeTheme,
    popupsInside,
    fileMarks,
    EditorView.domEventObservers({ compositionend: (_, editor) => void setTimeout(() => settled(editor), 100) }),
    EditorView.updateListener.of((update) => {
      for (const { effects } of update.transactions) for (const effect of effects) if (effect.is(typed)) typedIn(update.view, effect.value)
      // Vim goes on to move the cursor by the lines as it left them, so not before it is done.
      if (update.docChanged) queueMicrotask(() => settled(update.view))
      if (update.selectionSet || update.docChanged) cursorMoved(update.state)
      if (!update.geometryChanged) return
      const { scrollDOM } = update.view
      root.current?.style.setProperty('--below', `${Math.max(scrollDOM.clientHeight - rowHeight(update.view), 0)}px`)
      queueMicrotask(() => {
        if (view.current !== update.view) return
        jumped(update.view)
        scrolled(update.view)
      })
    }),
    writing.of(writingWith(user, language)),
  ])

  /** Unless the person is typing in a field elsewhere, as when a file takes a while to open. */
  const takeFocus = useEffectEvent((editor: EditorView) => {
    if (autoFocus && !document.activeElement?.matches('input:not([type=checkbox]), textarea')) editor.focus()
  })
  const goToPlace = useEffectEvent((editor: EditorView, anchor: number) => {
    isHeld.current = false
    if (back.current) back.current.isPlaced = true
    editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }), userEvent: 'select' })
  })

  const jumpsAtStart = useEffectEvent(() => jumps ?? { list: new Jumps(), key: '', tab: undefined })
  useEffect(() => {
    const { list } = jumpsAtStart()
    const editor = new EditorView({ parent: parent.current!, state: EditorState.create({ extensions: [list.extension, extensions()] }) })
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

  useEffect(() => {
    view.current?.dispatch({ effects: counting.reconfigure(isRelative.of(relativeNumbers)) })
  }, [relativeNumbers, counting])

  const isStarted = useRef(false)
  useEffect(() => {
    if (!isStarted.current) return void (isStarted.current = true)
    view.current?.dispatch({ effects: [reading.reconfigure(readOnly === undefined ? [] : readOnlyText(readOnly)), writing.reconfigure(writingWith(user, language))] })
  }, [readOnly, user, language, reading, writing])

  const undoChange = useEffectEvent((change: ShownChange) => onUndo?.(change))
  const revertChange = useEffectEvent((editor: EditorView, change: ShownChange) => {
    const section = editor.state.field(sectionsIn).find(({ file }) => file.path === change.path)
    if (!section?.source) return
    undo.stopCapturing()
    save(editor.state, [{ path: change.path, edits: [editBetween(section.source.text, withoutChange(section, change.change))] }], undo)
    undo.stopCapturing()
    onEdit?.([change.path])
  })
  const canUndo = !!onUndo
  useEffect(() => {
    const undoIt: TakeBack = { label: 'Undo this change', run: (_, change) => undoChange(change) }
    const revertIt: TakeBack = { label: 'Revert this change', run: (editor, change) => revertChange(editor, change) }
    const takeBack = ({ path }: ShownChange, state: EditorState) => {
      const file = state.field(sectionsIn).find((section) => section.file.path === path)?.file
      if (file?.kind !== 'changed') return null
      return canUndo ? undoIt : file.canEdit && liveTextOf(file) && !state.readOnly ? revertIt : null
    }
    view.current?.dispatch({ effects: undoing.reconfigure(changes(takeBack)) })
  }, [canUndo, undoing])

  // Until everything is there it isn't as it was left, unless the person already moved.
  const read = useEffectEvent(() => (view.current && (isAllHere || !isHeld.current) ? viewOf(view.current, waiting.current) : null))
  const start = useEffectEvent(() => {
    const left = savedView?.view()
    back.current = left?.kind === 'left' ? { view: left, isPlaced: !!jump } : null
    waiting.current = left?.kind === 'left' ? [...left.folds] : []
    isHeld.current = true
    return savedView?.follow(() => read())
  })
  // Its cleanup comes while the editor is still on the page, and the other effects' may not.
  useLayoutEffect(() => start(), [savedView])

  const show = useEffectEvent((editor: EditorView) => {
    draw(editor, closed)
    restore(editor)
    const came = editor.state.field(sectionsIn).filter(({ source, file }) => source && unfolding.current.delete(file.path))
    const folds = came.flatMap((section) => foldsIn(editor.state, section.from, endOf(section)))
    if (folds.length > 0) editor.dispatch({ effects: folds.map((range) => unfoldEffect.of(range)) })
    reveal(editor)
    stick(editor)
  })
  useEffect(() => {
    if (view.current) show(view.current)
  }, [files, closed])

  // Once the files are there, as places in them move with every change to the text.
  const placeAtStart = useEffectEvent((editor: EditorView) => {
    const { list, key, tab } = jumpsAtStart()
    const jumpedTo = isOneFile ? list.startIn(key, tab, editor.state.doc.length) : undefined
    if (list.follow(editor, key, tab, !isOneFile)) editor.focus()
    if (jumpedTo !== undefined) goToPlace(editor, jumpedTo)
    cursorMoved(editor.state)
  })
  useEffect(() => {
    if (view.current) placeAtStart(view.current)
  }, [])
  const isWritten = readOnly === undefined
  useEffect(() => {
    if (view.current) takeFocus(view.current)
  }, [isWritten])
  useEffect(() => {
    const editor = view.current
    if (!editor || !goTo) return
    const sections = editor.state.field(sectionsIn)
    if (!sections[0]) return
    const { path } = sections[0].file
    goToPlace(editor, positionOf(sections, { path, offset: offsetOf(textOfFile(sections, path), goTo) }) ?? 0)
    takeFocus(editor)
  }, [goTo])

  useEffect(() => view.current?.dispatch(showMarks(marks ?? [])), [marks])

  useEffect(() => {
    if (!jump) return
    isHeld.current = true
    if (back.current) back.current.isPlaced = true
    if (view.current) jumped(view.current)
  }, [jump])
  // What is below a file's row can grow at any time, as when an image loads.
  useEffect(() => {
    const observer = new ResizeObserver(() => view.current?.requestMeasure())
    for (const [, dom] of headers) observer.observe(dom)
    return () => observer.disconnect()
  }, [files, closed, headers])
  // Files above may still be loading; stay at the file until the person moves.
  function letGo() {
    isHeld.current = false
  }

  const top = stuck && files.find((f) => f.path === stuck.path)
  const rowProps = (file: BufferFile) => ({ file, onToggle: () => toggle(file.path), onSelectTo: () => selectTo(file.path), link: linkTo?.(file) ?? null, linkKeys: vimKeys ? 'g f' : undefined, actions: actions?.(file) })
  return (
    <div ref={root} onWheel={letGo} onTouchMove={letGo} onPointerDown={letGo} onKeyDown={letGo} {...stylex.props(styles.root)}>
      <div ref={parent} {...stylex.props(styles.editor)} />
      {top && createPortal(
        <div inert={stuck.shift < 0} style={{ transform: `translateY(${stuck.shift}px)` }} {...stylex.props(styles.stuck)}>
          <FileRow {...rowProps(top)} isOpen />
        </div>,
        stuck.scroller,
      )}
      {!isOneFile && files.map((file) =>
        closed.has(file.path) ? (
          createPortal(<FileRow {...rowProps(file)} isOpen={false} />, rowOf(file.path, true), `closed ${file.path}`)
        ) : (
          createPortal(
            <>
              {reader?.(file.path)}
              <div {...stylex.props(file === top && styles.covered)}>
                <FileRow {...rowProps(file)} isOpen />
              </div>
              {below?.(file)}
            </>,
            rowOf(file.path),
            file.path,
          )
        ),
      )}
    </div>
  )
}
