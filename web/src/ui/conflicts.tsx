import { type EditorState, type Extension, type Range, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import * as stylex from '@stylexjs/stylex'
import { Button } from 'react-aria-components'
import { createRoot, type Root } from 'react-dom/client'

import { conflictsIn } from '../lib/conflict-markers'
import { sectionsIn } from '../lib/multibuffer'
import { asOwnStep } from '../lib/undo'
import { cls, shared } from './styles'
import { color, font, radius, text } from './tokens.stylex'

const styles = stylex.create({
  button: { paddingInline: 8, height: 20, lineHeight: '20px', borderRadius: radius.inner, fontSize: text.small, fontWeight: 500 },
  mine: { color: color.ok },
  mineHovered: { backgroundColor: color.okSoft },
  theirs: { color: color.accentText },
  theirsHovered: { backgroundColor: color.accentSoft },
})

export type Keep = 'mine' | 'theirs' | 'both'
/** The lines of a conflict in the editor, each with what it is. */
type Conflict = { line: number; is: 'open' | 'mine' | 'between' | 'theirs' | 'close' }[]

/** Where only parts of files are shown, a conflict has to be there in full: what is kept or not has to be in sight. */
function conflictsOf(state: EditorState): Conflict[] {
  const { doc } = state
  const sections = state.field(sectionsIn, false)
  if (!sections) return named([...doc.iterLines()].map((text, i) => ({ line: i + 1, text })))
  return sections.flatMap(({ from, lines }) => {
    const parts: { line: number; text: string }[][] = [[]]
    let line = doc.lineAt(from).number
    for (const { kind, text, gap } of lines) {
      if (gap) parts.push([])
      if (kind === 'same' || kind === 'added') parts.at(-1)!.push({ line, text })
      line++
    }
    return parts.flatMap(named)
  })
}

const named = (lines: { line: number; text: string }[]): Conflict[] =>
  conflictsIn(lines.map(({ text }) => text)).map(({ mine, between, theirs }) =>
    lines.slice(mine - 1, theirs).map(({ line }, i) => {
      const at = mine + i
      return { line, is: at === mine ? 'open' : at === between ? 'between' : at === theirs ? 'close' : at < between ? 'mine' : 'theirs' }
    }),
  )

/** Takes the markers of a conflict away, and the lines that aren't kept. */
function settle(view: EditorView, conflict: Conflict, keep: Keep) {
  const { doc } = view.state
  // The markers are never kept.
  const kept: string[] = keep === 'both' ? ['mine', 'theirs'] : [keep]
  const gone = conflict.filter(({ is }) => !kept.includes(is)).map(({ line }) => doc.line(line))
  // With the line's break, which the last line of the text doesn't have.
  const changes = gone.map(({ from, to }) => ({ from, to: Math.min(to + 1, doc.length) }))
  asOwnStep(view, () => view.dispatch({ changes, userEvent: 'conflict' }))
}

/** Settles the conflict that has one of its outer markers on `line`. */
export function settleAt(view: EditorView, line: number, keep: Keep) {
  const conflict = conflictsOf(view.state).find((found) => found[0].line === line || found.at(-1)!.line === line)
  if (conflict) settle(view, conflict, keep)
}

/** What settles a conflict, on one of its sides. */
export function KeepButtons({ side, onKeep }: { side: 'mine' | 'theirs'; onKeep: (keep: Keep) => void }) {
  const [look, hovered] = side === 'mine' ? [styles.mine, styles.mineHovered] : [styles.theirs, styles.theirsHovered]
  const button = (label: string, keep: Keep) => (
    <Button onPress={() => onKeep(keep)} className={(s) => cls(styles.button, look, (s.isHovered || s.isPressed) && hovered, s.isFocusVisible && shared.focus)}>
      {label}
    </Button>
  )
  return (
    <>
      {button('Use this', side)}
      {side === 'mine' && button('Keep both', 'both')}
    </>
  )
}

const roots = new WeakMap<HTMLElement, Root>()

/** The buttons at the end of a marker's line. */
class Buttons extends WidgetType {
  private readonly side: 'mine' | 'theirs'
  constructor(side: 'mine' | 'theirs') {
    super()
    this.side = side
  }

  eq(other: Buttons) {
    return other.side === this.side
  }

  toDOM(view: EditorView) {
    const dom = document.createElement('span')
    dom.className = 'cm-conflictButtons'
    dom.setAttribute('role', 'group')
    dom.setAttribute('aria-label', this.side === 'mine' ? 'Conflict, this session' : 'Conflict, other version')
    const then = (keep: Keep) => {
      const { number } = view.state.doc.lineAt(view.posAtDOM(dom))
      settleAt(view, number, keep)
      view.focus()
    }
    const root = createRoot(dom)
    roots.set(dom, root)
    root.render(<KeepButtons side={this.side} onKeep={then} />)
    return dom
  }

  ignoreEvent() {
    return true
  }

  destroy(dom: HTMLElement) {
    // Later, as React may be the one that is drawing now.
    queueMicrotask(() => roots.get(dom)?.unmount())
  }
}

const line = (name: string) => Decoration.line({ class: name })
const looks = {
  open: line('cm-conflictMarker cm-conflictMine'),
  mine: line('cm-conflictMine'),
  between: line('cm-conflictMarker'),
  theirs: line('cm-conflictTheirs'),
  close: line('cm-conflictMarker cm-conflictTheirs'),
}
/** The buttons for each side are at the end of the marker that the side is next to. */
const buttons: Partial<Record<Conflict[number]['is'], Decoration>> = {
  open: Decoration.widget({ widget: new Buttons('mine'), side: 1 }),
  close: Decoration.widget({ widget: new Buttons('theirs'), side: 1 }),
}

function drawn(state: EditorState): DecorationSet {
  const { doc, readOnly } = state
  const all: Range<Decoration>[] = []
  for (const conflict of conflictsOf(state)) {
    for (const { line, is } of conflict) {
      const { from, to } = doc.line(line)
      all.push(looks[is].range(from))
      if (!readOnly && buttons[is]) all.push(buttons[is].range(to))
    }
  }
  return Decoration.set(all, true)
}

const isSame = (a: EditorState, b: EditorState) => a.doc === b.doc && a.readOnly === b.readOnly && a.field(sectionsIn, false) === b.field(sectionsIn, false)
const field = StateField.define<DecorationSet>({
  create: drawn,
  update: (found, tr) => (isSame(tr.startState, tr.state) ? found : drawn(tr.state)),
  provide: (self) => EditorView.decorations.from(self),
})

const look = EditorView.theme({
  '.cm-conflictMine': { backgroundColor: color.okSoft },
  '.cm-conflictTheirs': { backgroundColor: color.accentSoft },
  '.cm-conflictMarker, .cm-conflictMarker span': { color: color.ink3 },
  '.cm-conflictButtons': { display: 'inline-flex', gap: '8px', marginLeft: '20px', verticalAlign: 'middle', fontFamily: font.ui },
})

/** Colors both versions of each conflict in the text, with buttons that settle it. */
export const conflicts: Extension = [field, look]
