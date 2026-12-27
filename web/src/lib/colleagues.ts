/** Everyone's cursors in the files of a multibuffer. */
import { foldedRanges } from '@codemirror/language'
import { type ChangeDesc, type EditorState, EditorSelection, type Extension, type Range, StateEffect } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, layer, type LayerMarker, RectangleMarker, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { endOf, gapsOf, placeAt, rangesOf, type Section, shownLines } from './buffer-edit'
import { type LiveText, liveOf } from './diff-buffer'
import { sectionsIn } from './multibuffer'

/** What others see at someone's cursor. */
export type User = { name: string; color: string; colorLight: string }
type Cursor = { anchor: Y.RelativePosition; head: Y.RelativePosition }
type Presence = { user?: User; cursor?: Cursor | null }

/** Where a colleague's cursor is in the buffer, if its line is shown, and what is shown of their selection. */
export type Colleague = { user: User; head: number | null; isForward: boolean; selected: { from: number; to: number }[] }

const nobody: User = { name: 'Someone', color: 'gray', colorLight: 'lightgray' }

function offsetIn({ text }: LiveText, place: Y.RelativePosition) {
  try {
    const found = Y.createAbsolutePositionFromRelativePosition(place, text.doc!)
    return found?.type === text ? found.index : null
  } catch {
    // Their browser can send anything.
    return null
  }
}

/** Their colors go into a style, so only ones that are nothing but a color count. */
function userFrom(sent: Partial<User>): User {
  const color = (key: 'color' | 'colorLight') => (CSS.supports('color', String(sent[key])) ? String(sent[key]) : nobody[key])
  return { name: String(sent.name ?? nobody.name), color: color('color'), colorLight: color('colorLight') }
}

export function colleaguesIn(sections: Section[]): Colleague[] {
  return sections.flatMap(({ file }) => {
    const now = liveOf(file)
    if (!now) return []
    return [...(now.awareness.getStates() as Map<number, Presence>)].flatMap(([client, { user, cursor }]) => {
      if (client === now.awareness.clientID || !cursor) return []
      const [anchor, head] = [offsetIn(now, cursor.anchor), offsetIn(now, cursor.head)]
      if (anchor === null || head === null) return []
      const selected = anchor === head ? [] : rangesOf(sections, file.path, Math.min(anchor, head), Math.max(anchor, head))
      return { user: user ?? nobody, head: rangesOf(sections, file.path, head, head)[0]?.from ?? null, isForward: head > anchor, selected }
    })
  })
}

/** Your cursor in the file it is in, and as much of what is selected as is shown around it with no lines left out; null where nothing can be typed. */
export function cursorIn(sections: Section[], { anchor, head }: { anchor: number; head: number }): { now: LiveText; cursor: Cursor } | null {
  const section = sections.findLast(({ from }) => from <= head)
  const now = section && liveOf(section.file)
  const place = now && placeAt(sections, head)
  if (!place) return null
  const pos = Math.min(Math.max(anchor, section.from), endOf(section))
  const shown = shownLines(section, 'now')
  const around = shown.findIndex(({ at, length }) => at <= place.offset && place.offset <= at + length)
  const isApart = (i: number) => shown[i - 1].at + shown[i - 1].length + 1 !== shown[i].at
  let [first, end] = [around, around + 1]
  while (first > 0 && !isApart(first)) first--
  while (end < shown.length && !isApart(end)) end++
  const lines = shown.slice(first, end)
  // In a removed line, the selection starts at the one after it.
  const line = pos < head ? (lines.find(({ from, length }) => from + length >= pos) ?? lines.at(-1)!) : (lines.findLast(({ from }) => from <= pos) ?? lines[0])
  const at = (offset: number) => Y.createRelativePositionFromTypeIndex(now.text, offset)
  return { now, cursor: { anchor: at(line.at + Math.min(Math.max(pos - line.from, 0), line.length)), head: at(place.offset) } }
}

const isSameCursor = (a: Cursor, b: Cursor) => Y.compareRelativePositions(a.anchor, b.anchor) && Y.compareRelativePositions(a.head, b.head)

type Caret = { user: User; at: number; side: -1 | 1; isAtTop: boolean }

/** A caret where it is on the screen. It lies over the text and is no part of it, so the text can't move when it comes or goes. */
class CaretMarker implements LayerMarker {
  private readonly caret: Caret
  private readonly place: RectangleMarker
  constructor(caret: Caret, place: RectangleMarker) {
    this.caret = caret
    this.place = place
  }
  eq({ caret: { user, isAtTop }, place }: CaretMarker) {
    return user.name === this.caret.user.name && user.color === this.caret.user.color && isAtTop === this.caret.isAtTop && place.eq(this.place)
  }
  draw() {
    const { user, isAtTop } = this.caret
    const row = document.createElement('div')
    row.className = `cm-colleagueRow${isAtTop ? ' cm-colleagueAtTop' : ''}`
    row.style.top = `${this.place.top}px`
    row.style.height = `${this.place.height}px`
    row.style.setProperty('--left', `${this.place.left}px`)
    row.style.setProperty('--color', user.color)
    const add = (parent: HTMLElement, className: string) => {
      const dom = parent.appendChild(document.createElement('div'))
      dom.className = className
      return dom
    }
    add(row, 'cm-colleague')
    add(add(row, 'cm-colleagueLabel'), 'cm-colleagueName').textContent = user.name
    return row
  }
}

function drawn({ state }: EditorView): { selected: DecorationSet; carets: Caret[] } {
  const sections = state.field(sectionsIn)
  const all: Range<Decoration>[] = []
  const carets: Caret[] = []
  // Under a file's row or the button of a gap.
  const tops = new Set(sections.flatMap((section) => [section.from, ...gapsOf(section).flatMap(({ pos, isBelow }) => (isBelow ? [] : pos))]))
  for (const { user: sent, head, isForward, selected } of colleaguesIn(sections)) {
    const user = userFrom(sent)
    const attributes = { style: `background-color: ${user.colorLight}` }
    for (const { from, to } of selected) {
      const [first, last] = [state.doc.lineAt(from).number, state.doc.lineAt(to).number]
      // The lines between the first and the last are selected whole.
      for (let n = first + 1; n < last; n++) all.push(Decoration.line({ attributes, class: 'cm-colleagueLines' }).range(state.doc.line(n).from))
      for (const n of new Set([first, last])) {
        const line = state.doc.line(n)
        const [start, end] = [Math.max(from, line.from), Math.min(to, line.to)]
        if (start < end) all.push(Decoration.mark({ attributes, class: 'cm-colleagueText' }).range(start, end))
      }
    }
    if (head !== null) carets.push({ user, at: head, side: isForward ? -1 : 1, isAtTop: tops.has(state.doc.lineAt(head).from) })
  }
  return { selected: Decoration.set(all, true), carets }
}

const moved = StateEffect.define<null>()

class Colleagues {
  shown: ReturnType<typeof drawn>
  private readonly view: EditorView
  private followed = new Set<Awareness>()
  /** Where others see your cursor. */
  private shownIn: Awareness | null = null

  constructor(view: EditorView) {
    this.view = view
    this.follow()
    this.shown = drawn(view)
  }

  private readonly changed = ({ added, updated, removed }: Record<string, number[]>) => {
    const own = this.shownIn?.clientID
    if ([...added, ...updated, ...removed].some((client) => client !== own)) this.view.dispatch({ effects: moved.of(null) })
  }

  private follow() {
    for (const awareness of this.followed) awareness.off('change', this.changed)
    this.followed = new Set(this.view.state.field(sectionsIn).flatMap(({ file }) => liveOf(file)?.awareness ?? []))
    for (const awareness of this.followed) awareness.on('change', this.changed)
  }

  update({ view, state, startState, transactions, changes }: ViewUpdate) {
    const sections = state.field(sectionsIn)
    const isShownAnew = sections !== startState.field(sectionsIn)
    if (isShownAnew) this.follow()
    // What was just typed isn't in the shared text yet.
    if (sections.some(({ isTyped }) => isTyped)) this.move(changes)
    else if (isShownAnew || transactions.some(({ effects }) => effects.some((effect) => effect.is(moved)))) this.shown = drawn(view)
  }

  private move(changes: ChangeDesc) {
    const { selected, carets } = this.shown
    this.shown = { selected: selected.map(changes), carets: carets.map((caret) => ({ ...caret, at: changes.mapPos(caret.at, caret.side) })) }
  }

  /** Shows others where your cursor is, and that it isn't where it was. */
  show(user: User) {
    const { state, hasFocus, dom } = this.view
    // Its file isn't shown here anymore.
    if (this.shownIn && !this.followed.has(this.shownIn)) this.hide()
    if (!hasFocus || !dom.ownerDocument.hasFocus()) return
    const found = cursorIn(state.field(sectionsIn), state.selection.main)
    const awareness = found?.now.awareness ?? null
    if (awareness !== this.shownIn) this.hide()
    if (!found || !awareness) return
    this.shownIn = awareness
    const { cursor } = (awareness.getLocalState() ?? {}) as Presence
    if (!cursor || !isSameCursor(cursor, found.cursor)) awareness.setLocalState({ user, cursor: found.cursor })
  }

  private hide() {
    const { shownIn } = this
    this.shownIn = null
    shownIn?.setLocalState(null)
  }

  destroy() {
    for (const awareness of this.followed) awareness.off('change', this.changed)
    this.hide()
  }
}

const plugin = ViewPlugin.fromClass(Colleagues, { decorations: ({ shown }) => shown.selected })

function isFolded(state: EditorState, at: number) {
  let isInside = false
  foldedRanges(state).between(at, at, (from, to) => void (isInside ||= from < at && at < to))
  return isInside
}

const carets = layer({
  above: true,
  class: 'cm-colleagues',
  update: ({ transactions }) => transactions.length > 0,
  markers: (view) =>
    view.plugin(plugin)!.shown.carets.filter(({ at }) => !isFolded(view.state, at)).flatMap((caret) => RectangleMarker.forRange(view, '', EditorSelection.cursor(caret.at, caret.side)).map((place) => new CaretMarker(caret, place))),
})

/** Shows colleagues' cursors, and yours to them as `user`. Comes after what saves the text that is typed. */
export const colleagues = (user: User): Extension => [plugin, carets, EditorView.updateListener.of(({ view }) => view.plugin(plugin)?.show(user))]
