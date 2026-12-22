import { foldedRanges, unfoldEffect } from '@codemirror/language'
import { type EditorState, type Extension, type Range, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'

import { type Change, changeAt, changes, original, revert } from '../lib/changes'
import { changedWords, type Span } from '../lib/diff-rows'
import { typstSyntax } from '../lib/typst-syntax'
import { asOwnStep } from '../lib/undo'
import { codeColors } from './code-theme'
import { color, font, radius, text } from './tokens.stylex'

/** In a longer change, what is different inside each line is left out. */
const MOST_LINES_BY_WORD = 200

type Open = { at: number; change: Change; look: DecorationSet }

const show = StateEffect.define<Change | null>()

const startOf = ({ doc }: EditorState, { line }: Change) => (line <= doc.lines ? doc.line(line).from : doc.length)

function openAt(state: EditorState, change: Change): Open {
  const { doc } = state
  const at = startOf(state, change)
  const words = change.count + change.before.length > MOST_LINES_BY_WORD ? [] : change.before.map((line, i) => (i < change.count ? changedWords(line, doc.line(change.line + i).text) : null))
  const before = change.before.map((line, i): Span[] => words[i]?.before ?? [{ text: line, changed: false }])
  const isAfterText = change.line > doc.lines
  const look: Range<Decoration>[] = [Decoration.widget({ widget: new Before(state, change, before), block: true, side: isAfterText ? 1 : -1 }).range(at)]
  for (let i = 0; i < change.count; i++) {
    let from = doc.line(change.line + i).from
    look.push(newLine.range(from))
    for (const span of words[i]?.after ?? []) {
      if (span.changed) look.push(newText.range(from, from + span.text.length))
      from += span.text.length
    }
  }
  return { at, change, look: Decoration.set(look, true) }
}

const newLine = Decoration.line({ class: 'cm-newLine' })
const newText = Decoration.mark({ class: 'cm-newText' })

const field = StateField.define<Open | null>({
  create: () => null,
  update(open, tr) {
    for (const effect of tr.effects) if (effect.is(show)) return effect.value && openAt(tr.state, effect.value)
    if (!open || tr.startState.field(changes) === tr.state.field(changes)) return open
    // Follows the change while people type in it, and closes once nothing is different.
    const isBelow = open.change.line > tr.startState.doc.lines
    const change = changeAt(tr.state, tr.state.doc.lineAt(tr.changes.mapPos(open.at, -1)).number, isBelow)
    return change ? openAt(tr.state, change) : null
  },
  provide: (self) => EditorView.decorations.from(self, (open) => open?.look ?? Decoration.none),
})

/** Shows a change in place, or puts it away if it is the one showing. */
export function toggleChange(view: EditorView, change: Change) {
  const { state } = view
  const from = startOf(state, change)
  if (state.field(field)?.change === change) return view.dispatch({ effects: show.of(null) })
  const to = change.count > 0 ? state.doc.line(change.line + change.count - 1).to : from
  const effects: StateEffect<unknown>[] = [show.of(change)]
  foldedRanges(state).between(from, to, (start, end) => {
    if (start < from) effects.push(unfoldEffect.of({ from: start, to: end }))
  })
  view.dispatch({ effects })
}

/** The lines as they were, above the ones that replaced them. */
class Before extends WidgetType {
  private readonly whole: string
  private readonly change: Change
  private readonly lines: Span[][]
  private readonly canRevert: boolean

  constructor(state: EditorState, change: Change, lines: Span[][]) {
    super()
    this.whole = state.facet(original) ?? ''
    this.canRevert = !state.readOnly
    this.change = change
    this.lines = lines
  }

  eq(other: Before) {
    return other.whole === this.whole && other.canRevert === this.canRevert && other.change.lineBefore === this.change.lineBefore && (other.change.count === 0) === (this.change.count === 0) && JSON.stringify(other.lines) === JSON.stringify(this.lines)
  }

  toDOM(view: EditorView) {
    const dom = element('div', 'cm-before')
    dom.setAttribute('role', 'group')
    dom.setAttribute('aria-label', 'Change')
    const { count, before } = this.change
    const bar = element('div', 'cm-before-bar')
    bar.append(element('span', 'cm-before-kind', before.length === 0 ? 'Added' : count === 0 ? 'Deleted' : 'Edited'))
    if (this.canRevert) {
      bar.append(
        button('Revert', () => {
          const open = view.state.field(field)
          if (!open) return
          asOwnStep(view, () => view.dispatch({ changes: revert(view.state, open.change), effects: show.of(null), userEvent: 'revert' }))
          view.focus()
        }),
      )
    }
    bar.append(
      button('Close', () => {
        view.dispatch({ effects: show.of(null) })
        view.focus()
      }),
    )
    const lines = element('div', 'cm-before-lines')
    lines.append(...paint(this.whole, this.change.lineBefore, this.lines))
    dom.append(bar, lines)
    return dom
  }
}

function element(tag: string, className: string, content = '') {
  const dom = document.createElement(tag)
  dom.className = className
  dom.textContent = content
  return dom
}

function button(name: string, onClick: () => void) {
  const dom = element('button', 'cm-before-button', name) as HTMLButtonElement
  dom.type = 'button'
  dom.onmousedown = (event) => event.preventDefault()
  dom.onclick = onClick
  return dom
}

let parsed: { text: string; tree: ReturnType<typeof typstSyntax.parser.parse> } | null = null

/** Kept for the next key typed in the open change, as the original stays the same. */
function syntaxOf(text: string) {
  if (parsed?.text !== text) parsed = { text, tree: typstSyntax.parser.parse(text) }
  return parsed.tree
}

/** Lines of `whole`, the first being line `start` counting from 0, in the colors of the editor. */
function paint(whole: string, start: number, lines: Span[][]) {
  let at = 0
  for (let i = 0; i < start; i++) at = whole.indexOf('\n', at) + 1
  const end = at + lines.reduce((n, spans) => n + spans.reduce((m, span) => m + span.text.length, 1), 0)
  const colors: { from: number; to: number; classes: string }[] = []
  highlightTree(syntaxOf(whole), codeColors, (from, to, classes) => colors.push({ from, to, classes }), at, end)
  let next = 0
  return lines.map((spans) => {
    const line = element('div', 'cm-before-line')
    for (const span of spans) {
      const parent = span.changed ? line.appendChild(element('span', 'cm-before-text')) : line
      const to = at + span.text.length
      while (at < to) {
        while (next < colors.length && colors[next].to <= at) next++
        const piece = colors[next]
        const isColored = piece !== undefined && piece.from <= at
        const until = Math.min(to, isColored ? piece.to : (piece?.from ?? to))
        const content = whole.slice(at, until)
        parent.append(isColored ? element('span', piece.classes, content) : content)
        at = until
      }
    }
    if (!line.hasChildNodes()) line.append(document.createElement('br'))
    at++
    return line
  })
}

const look = EditorView.theme({
  '.cm-before-bar': { display: 'flex', alignItems: 'center', gap: '4px', padding: '3px 8px 3px 4px', backgroundColor: color.hover, fontFamily: font.ui, fontSize: text.small },
  '.cm-before-kind': { flex: '1', color: color.ink2 },
  '.cm-before-lines': { maxHeight: '40vh', overflowY: 'auto', backgroundColor: color.badSoft },
  '.cm-before-line': { paddingInline: '4px 20px' },
  '.cm-before-text': { backgroundColor: color.badSoft, borderRadius: '2px' },
  '.cm-before-button': {
    height: '20px',
    paddingInline: '7px',
    borderRadius: radius.inner,
    backgroundColor: color.card,
    boxShadow: `inset 0 0 0 1px ${color.lineStrong}`,
    color: color.ink,
    fontSize: 'inherit',
    fontWeight: '500',
    cursor: 'default',
  },
  '.cm-before-button:hover': { backgroundImage: `linear-gradient(${color.hover}, ${color.hover})` },
  '.cm-before-button:focus-visible': { outline: `2px solid ${color.accent}`, outlineOffset: '1px' },
  '.cm-newLine': { backgroundColor: color.okSoft },
  '.cm-newText': { backgroundColor: color.okSoft, borderRadius: '2px' },
})

/** A change, opened from its mark in the gutter: what was there before, and a way to put it back. */
export const openChange: Extension = [field, look]
