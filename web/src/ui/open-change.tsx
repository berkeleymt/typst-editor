import { foldedRanges, unfoldEffect } from '@codemirror/language'
import { searchPanelOpen } from '@codemirror/search'
import { type EditorState, type Extension, type Range, RangeSet, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, gutterLineClass, GutterMarker, gutterWidgetClass, keymap, lineNumberWidgetMarker, ViewPlugin, WidgetType } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { createRoot, type Root } from 'react-dom/client'

import { changeStarts } from '../lib/buffer-edit'
import { type Change, changeAt, changes, leftOf, original, revert } from '../lib/changes'
import { compareWords, type Span } from '../lib/compare'
import { typstSyntax } from '../lib/typst-syntax'
import { sectionsIn } from '../lib/multibuffer'
import { asOwnStep } from '../lib/undo'
import { defineJump } from '../lib/vim'
import { IconButton } from './button'
import { codeColors } from './code-theme'
import { Undo, X } from './icons'
import { color, font, text } from './tokens.stylex'

/** In a longer change, what is different inside each line is left out. */
const MOST_LINES_BY_WORD = 200

/** Original lines shown at most; all of them are on the page at once, so many would be slow. */
const MOST_OLD_LINES = 400

type Shown = { at: number; change: Change; look: Range<Decoration>[]; gutter: Range<GutterMarker>[] }
type Open = { shown: Shown[]; look: DecorationSet; gutter: RangeSet<GutterMarker> }

/** The changes to show, instead of the ones that are. */
const show = StateEffect.define<Change[]>()
/** With an edit that takes this change away. */
const gone = StateEffect.define<Change>()

const startOf = ({ doc }: EditorState, { line }: Change) => (line <= doc.lines ? doc.line(line).from : doc.length)

class LineClass extends GutterMarker {
  elementClass: string
  constructor(name: string) {
    super()
    this.elementClass = name
  }
}
const oldLineGutter = new LineClass('cm-oldLineGutter')
const newLineGutter = new LineClass('cm-newLineGutter')
/** Its mark for deleted lines is not needed while those lines are showing. */
const shownAbove = new LineClass('cm-shownAbove')
const shownBelow = new LineClass('cm-shownBelow')

const newLine = Decoration.line({ class: 'cm-newLine' })
const newLineBesideActions = Decoration.line({ class: 'cm-newLine cm-besideActions' })
const newText = Decoration.mark({ class: 'cm-newText' })

function openAt(state: EditorState, change: Change): Shown {
  const { doc } = state
  const { count, before, lineBefore } = change
  const at = startOf(state, change)
  const isByWord = count > 0 && before.length > 0 && count + before.length <= MOST_LINES_BY_WORD
  const words = isByWord ? compareWords(before, Array.from({ length: count }, (_, i) => doc.line(change.line + i).text)) : null
  const shown = before.slice(0, MOST_OLD_LINES).map((line, i): Span[] => words?.before[i] ?? [{ text: line, changed: false }])
  const place = { block: true, side: change.line > doc.lines ? 1 : -1 }
  const widgets: WidgetType[] = [
    new Actions(!state.readOnly),
  ]
  if (before.length > 0) widgets.push(new OldLines(lineBefore + 1, colored(state.facet(original) ?? '', lineBefore, shown), before.length - shown.length, count > 0))
  const look: Range<Decoration>[] = widgets.map((widget) => Decoration.widget({ widget, ...place }).range(at))
  const gutter: Range<GutterMarker>[] = []
  for (let i = 0; i < count; i++) {
    let from = doc.line(change.line + i).from
    look.push((i === 0 && before.length === 0 ? newLineBesideActions : newLine).range(from))
    gutter.push(newLineGutter.range(from))
    for (const span of words?.after[i] ?? []) {
      if (span.changed) look.push(newText.range(from, from + span.text.length))
      from += span.text.length
    }
  }
  if (count === 0) gutter.push(change.line <= doc.lines ? shownAbove.range(at) : shownBelow.range(doc.line(doc.lines).from))
  return { at, change, look, gutter }
}

const none: Open = { shown: [], look: Decoration.none, gutter: RangeSet.empty }

function openAll(state: EditorState, all: Iterable<Change>): Open {
  const shown = Array.from(all, (change) => openAt(state, change))
  if (shown.length === 0) return none
  return { shown, look: Decoration.set(shown.flatMap(({ look }) => look), true), gutter: RangeSet.of(shown.flatMap(({ gutter }) => gutter), true) }
}

const field = StateField.define<Open>({
  create: () => none,
  update(open, tr) {
    for (const effect of tr.effects) if (effect.is(show)) return openAll(tr.state, effect.value)
    if (open === none || tr.startState.field(changes) === tr.state.field(changes)) return open
    // Follows the changes while people type in them, and closes one once nothing is different.
    const { doc } = tr.startState
    const lineAt = (at: number, side: number) => tr.state.doc.lineAt(tr.changes.mapPos(at, side)).number
    const reverted = tr.effects.find((effect) => effect.is(gone))?.value
    const left = open.shown.map(({ at, change }) => {
      if (change === reverted) return
      const { line, count } = change
      const first = lineAt(at, -1)
      const last = lineAt(count > 0 ? doc.line(line + count - 1).to : at, 1)
      return changeAt(tr.state, first, line > doc.lines) ?? leftOf(tr, change, first, last)
    })
    // Two of them may have become one.
    return openAll(tr.state, new Set(left.filter((change) => change !== undefined)))
  },
  provide: (self) => [EditorView.decorations.from(self, ({ look }) => look), gutterLineClass.from(self, ({ gutter }) => gutter)],
})

const shownIn = (state: EditorState) => state.field(field).shown.map(({ change }) => change)

function showOnly(view: EditorView, all: Change[]) {
  const { state } = view
  const effects: StateEffect<unknown>[] = [show.of(all)]
  const folds = new Map<number, number>()
  for (const change of all) {
    const from = startOf(state, change)
    // Up to the start of the last line, as a fold that starts on that line hides what comes after it.
    const to = change.count > 0 ? state.doc.line(change.line + change.count - 1).from : from
    foldedRanges(state).between(from, to, (start, end) => {
      if (start < to && end >= from) folds.set(start, end)
    })
  }
  for (const [from, to] of folds) effects.push(unfoldEffect.of({ from, to }))
  view.dispatch({ effects })
  // For Escape to close them.
  view.focus()
}

/** Shows changes in place of any others, or puts them away if they are all showing. */
function toggle(view: EditorView, some: Change[]) {
  const shown = shownIn(view.state)
  showOnly(view, some.every((change) => shown.includes(change)) ? shown.filter((other) => !some.includes(other)) : some)
}
export const toggleChange = (view: EditorView, change: Change) => toggle(view, [change])

/** The change that the cursor's line is part of, or else the deleted lines right above and below it. */
export function toggleChangeAtCursor(view: EditorView) {
  const { doc, selection } = view.state
  const { number } = doc.lineAt(selection.main.head)
  const all = view.state.field(changes)
  const own = all.find(({ line, count }) => line <= number && number < line + count)
  const some = own ? [own] : all.filter(({ line, count }) => count === 0 && (line === number || line === number + 1))
  if (some.length > 0) toggle(view, some)
  return some.length > 0
}

export function toggleAllChanges(view: EditorView) {
  const all = view.state.field(changes)
  showOnly(view, shownIn(view.state).length < all.length ? all : [])
  return true
}

/** Puts the cursor on the closest change after or before its line, in any of the files shown, going around at the end. */
const goToChange = (by: 1 | -1) => (view: EditorView) => {
  const { doc, selection } = view.state
  const here = doc.lineAt(selection.main.head).number
  const marked = (view.state.field(changes, false) ?? []).map(({ line }) => Math.min(line, doc.lines))
  const lines = [...marked, ...changeStarts(view.state.field(sectionsIn, false) ?? []).map((start) => doc.lineAt(start).number)]
  const line = by > 0 ? (lines.find((line) => line > here) ?? lines[0]) : (lines.findLast((line) => line < here) ?? lines.at(-1))
  if (line === undefined) return false
  const at = doc.line(line).from
  view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }), userEvent: 'select' })
  return true
}
export const nextChange = goToChange(1)
export const previousChange = goToChange(-1)
defineJump(']c', nextChange)
defineJump('[c', previousChange)

/** The change that these buttons or original lines are of. */
const shownAt = (view: EditorView, dom: Element) => view.state.field(field).shown.find(({ at }) => at === view.posAtDOM(dom))?.change

export function closeChange(view: EditorView, dom: Element) {
  const change = shownAt(view, dom)
  if (change) toggleChange(view, change)
}

function closeIfOpen(view: EditorView) {
  if (view.state.field(field) === none || searchPanelOpen(view.state)) return false
  showOnly(view, [])
  return true
}

function revertChange(view: EditorView, dom: Element) {
  const change = shownAt(view, dom)
  if (!change) return
  asOwnStep(view, () => view.dispatch({ changes: revert(view.state, change), effects: gone.of(change), userEvent: 'revert' }))
}

/** Takes no room of its own: lies over the end of the first line of the change. */
class Actions extends WidgetType {
  private readonly canRevert: boolean

  constructor(canRevert: boolean) {
    super()
    this.canRevert = canRevert
  }

  eq(other: Actions) {
    return other.canRevert === this.canRevert
  }

  toDOM(view: EditorView) {
    const dom = element('div', 'cm-changeActions')
    dom.setAttribute('role', 'group')
    dom.setAttribute('aria-label', 'Change')
    const then = (act: (view: EditorView, dom: Element) => void) => () => {
      act(view, dom)
      view.focus()
    }
    // The editor leaves keys pressed on these buttons alone.
    dom.addEventListener('keydown', (event) => event.key === 'Escape' && closeIfOpen(view))
    const root = createRoot(dom)
    roots.set(dom, root)
    root.render(
      <>
        {this.canRevert && (
          <IconButton label="Revert" size="xs" onPress={then(revertChange)}>
            <Undo />
          </IconButton>
        )}
        <IconButton label="Close" size="xs" onPress={then(closeChange)}>
          <X />
        </IconButton>
      </>,
    )
    return dom
  }

  destroy(dom: HTMLElement) {
    // Later, as React may be the one that is drawing now.
    queueMicrotask(() => roots.get(dom)?.unmount())
  }
}

const roots = new WeakMap<HTMLElement, Root>()

const isFind = ({ key, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent) => key.toLowerCase() === 'f' && (ctrlKey || metaKey) && !altKey && !shiftKey

type Piece = { text: string; classes: string; changed: boolean }

/** The lines as they were. One widget for all, as a selection can't reach from one widget into another. */
class OldLines extends WidgetType {
  readonly first: number
  readonly lines: Piece[][]
  /** How many more there are than are shown. */
  private readonly more: number
  /** There are new lines in their place. */
  readonly isEdited: boolean

  constructor(first: number, lines: Piece[][], more: number, isEdited: boolean) {
    super()
    this.first = first
    this.lines = lines
    this.more = more
    this.isEdited = isEdited
  }

  eq(other: OldLines) {
    return other.first === this.first && other.more === this.more && other.isEdited === this.isEdited && JSON.stringify(other.lines) === JSON.stringify(this.lines)
  }

  /** Other keys would move or delete at the cursor, which is elsewhere while these lines have the focus. */
  ignoreEvent(event: Event) {
    return !(event instanceof KeyboardEvent && event.type === 'keydown' && (event.key === 'Escape' || isFind(event)))
  }

  toDOM(view: EditorView) {
    const dom = element('div', 'cm-oldLines')
    // Takes the focus, as the editor drops any selection but its own on each update while it has the focus itself.
    dom.tabIndex = -1
    // The browser clears a selection that is clicked on only after the click.
    dom.addEventListener('mousedown', (event) => event.button === 0 && !event.shiftKey && getSelection()?.removeAllRanges())
    dom.addEventListener('click', () => getSelection()?.isCollapsed && view.focus())
    this.draw(dom)
    return dom
  }

  /** Redraws in place, as people type in the new lines, keeping what is selected here. */
  updateDOM(dom: HTMLElement, view: EditorView, from: OldLines) {
    const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection()!
    const wasSelected = dom.contains(anchorNode) && dom.contains(focusNode)
    const ends = wasSelected ? [placeIn(dom, anchorNode!, anchorOffset), placeIn(dom, focusNode!, focusOffset)] : []
    dom.replaceChildren()
    this.draw(dom)
    if (!wasSelected) return true
    const [anchor, focus] = ends.map(({ row, column }) => {
      const now = row + from.first - this.first
      return textOf(from.lines[row]) === textOf(this.lines[now]) ? nodeAt(dom.children[now], column) : null
    })
    if (anchor && focus) getSelection()!.setBaseAndExtent(...anchor, ...focus)
    else if (dom === document.activeElement) queueMicrotask(() => view.focus())
    return true
  }

  private draw(dom: HTMLElement) {
    for (const pieces of this.lines) {
      const line = dom.appendChild(element('div', 'cm-oldLine'))
      for (const { text, classes, changed } of pieces) {
        const parent = changed ? line.appendChild(element('span', 'cm-oldText')) : line
        parent.append(classes ? element('span', classes, text) : text)
      }
      if (!line.hasChildNodes()) line.append(document.createElement('br'))
    }
    dom.firstElementChild!.classList.add('cm-besideActions')
    if (this.more > 0) dom.append(element('div', 'cm-moreOldLines', `${this.more} more deleted ${this.more === 1 ? 'line' : 'lines'}`))
  }
}

const textOf = (line: Piece[] | undefined) => line?.map(({ text }) => text).join('')

/** Which of the rows in `dom` a place is in, and how many characters into it. */
function placeIn(dom: HTMLElement, node: Node, offset: number) {
  if (node === dom) return { row: offset, column: 0 }
  const row = [...dom.children].findIndex((child) => child.contains(node))
  const before = document.createRange()
  before.setStart(dom.children[row], 0)
  before.setEnd(node, offset)
  return { row, column: before.toString().length }
}

function nodeAt(row: Element | undefined, column: number): [Node, number] | null {
  if (!row) return null
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) {
    const { length } = texts.currentNode as Text
    if (column <= length) return [texts.currentNode, column]
    column -= length
  }
  return [row, 0]
}

export const isOldLines = (widget: WidgetType): widget is OldLines => widget instanceof OldLines

class OldNumbers extends GutterMarker {
  private readonly first: number
  private readonly count: number

  constructor(first: number, count: number) {
    super()
    this.first = first
    this.count = count
  }

  eq(other: OldNumbers) {
    return other.first === this.first && other.count === this.count
  }

  toDOM() {
    const dom = element('div', 'cm-oldNumbers')
    for (let i = 0; i < this.count; i++) dom.append(element('div', '', String(this.first + i)))
    return dom
  }
}

/** Keeps each old number beside its line, which may wrap. */
const besideLines = ViewPlugin.define((view) => {
  const measure = {
    read: () => [...view.contentDOM.querySelectorAll('.cm-oldLine')].map((line) => line.getBoundingClientRect().height / view.scaleY),
    write(heights: number[]) {
      view.dom.querySelectorAll<HTMLElement>('.cm-oldNumbers > div').forEach((number, i) => (number.style.height = `${heights[i]}px`))
    },
  }
  return {
    update({ docChanged, geometryChanged, viewportChanged, startState, state }) {
      if (state.field(field) !== none && (docChanged || geometryChanged || viewportChanged || startState.field(field) !== state.field(field))) view.requestMeasure(measure)
    },
  }
})

/** Gives the editor the focus back when what had it in an open change goes away, whoever closed it. */
const keepFocus = ViewPlugin.define((view) => ({
  update({ startState, state }) {
    if (startState.field(field) === state.field(field) || !view.contentDOM.querySelector(':focus')) return
    queueMicrotask(() => document.activeElement === document.body && view.focus())
  },
}))

function element(tag: string, className: string, content = '') {
  const dom = document.createElement(tag)
  dom.className = className
  dom.textContent = content
  return dom
}

let parsed: { text: string; tree: ReturnType<typeof typstSyntax.parser.parse> } | null = null

/** Kept for the next key typed in the open change, as the original stays the same. */
function syntaxOf(text: string) {
  if (parsed?.text !== text) parsed = { text, tree: typstSyntax.parser.parse(text) }
  return parsed.tree
}

/** Lines of `whole`, the first being line `start` counting from 0, in the colors of the editor. */
function colored(whole: string, start: number, lines: Span[][]): Piece[][] {
  if (lines.length === 0) return []
  let at = 0
  for (let i = 0; i < start; i++) at = whole.indexOf('\n', at) + 1
  const end = at + lines.reduce((n, spans) => n + spans.reduce((m, span) => m + span.text.length, 1), 0)
  const colors: { from: number; to: number; classes: string }[] = []
  highlightTree(syntaxOf(whole), codeColors, (from, to, classes) => colors.push({ from, to, classes }), at, end)
  let next = 0
  return lines.map((spans) => {
    const pieces: Piece[] = []
    for (const { text, changed } of spans) {
      const to = at + text.length
      while (at < to) {
        while (next < colors.length && colors[next].to <= at) next++
        const color = colors[next]
        const isColored = color !== undefined && color.from <= at
        const until = Math.min(to, isColored ? color.to : (color?.from ?? to))
        pieces.push({ text: whole.slice(at, until), classes: isColored ? color.classes : '', changed })
        at = until
      }
    }
    at++
    return pieces
  })
}

const look = EditorView.theme({
  '.cm-changeActions': { position: 'relative', zIndex: '2', height: '0', display: 'flex', justifyContent: 'flex-end', gap: '4px', paddingRight: '8px', fontFamily: font.ui },
  // In the middle of the first line.
  '.cm-changeActions > button': { marginTop: `calc((1.65 * ${text.code} - 20px) / 2)` },
  '.cm-line.cm-besideActions, .cm-oldLine.cm-besideActions': { paddingRight: '60px' },
  '.cm-oldLines': { backgroundColor: color.diffDeletedLine, cursor: 'text', userSelect: 'text', outline: 'none' },
  '.cm-oldLine, .cm-moreOldLines': { paddingInline: '4px 20px' },
  '.cm-moreOldLines': { color: color.ink2, fontFamily: font.ui },
  '.cm-newLine': { backgroundColor: color.diffAddedLine },
  '.cm-oldText': { backgroundColor: color.diffDeletedWord },
  '.cm-newText': { backgroundColor: color.diffAddedWord },
  '.cm-oldLineGutter': { overflow: 'hidden', backgroundColor: color.diffDeletedNumber, color: color.diffDeleted },
  '.cm-newLineGutter': { backgroundColor: color.diffAddedNumber, color: color.diffAdded },
  // Not a border, which would widen the gutter and move the text.
  '.cm-foldGutter .cm-oldLineGutter, .cm-foldGutter .cm-newLineGutter': { boxShadow: `inset -2px 0 ${color.panel}` },
})

/** Changes, opened in the text: what was there before, and a way to put it back. */
export const openChange: Extension = [
  field,
  keymap.of([{ key: 'Escape', run: closeIfOpen }]),
  besideLines,
  keepFocus,
  look,
  gutterWidgetClass.of((_, widget) => (isOldLines(widget) ? oldLineGutter : null)),
  lineNumberWidgetMarker.of((_, widget) => (isOldLines(widget) ? new OldNumbers(widget.first, widget.lines.length) : null)),
]
