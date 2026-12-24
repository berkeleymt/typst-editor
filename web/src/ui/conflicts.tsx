import { type EditorState, type Extension, type Range, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import { createRoot, type Root } from 'react-dom/client'

import { conflictsOf, type Marked } from '../lib/conflict-markers'
import { asOwnStep } from '../lib/undo'
import { Button } from './button'
import { color, font } from './tokens.stylex'

type Keep = 'mine' | 'theirs' | 'both'

/** Takes the markers of a conflict away, and the lines that aren't kept. */
function settle(view: EditorView, { mine, between, theirs }: Marked, keep: Keep) {
  const { doc } = view.state
  const start = (line: number) => (line > doc.lines ? doc.length : doc.line(line).from)
  const changes =
    keep === 'mine'
      ? [{ from: start(mine), to: start(mine + 1) }, { from: start(between), to: start(theirs + 1) }]
      : keep === 'theirs'
        ? [{ from: start(mine), to: start(between + 1) }, { from: start(theirs), to: start(theirs + 1) }]
        : [mine, between, theirs].map((line) => ({ from: start(line), to: start(line + 1) }))
  asOwnStep(view, () => view.dispatch({ changes, userEvent: 'conflict' }))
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
    const then = (keep: Keep) => () => {
      const { number } = view.state.doc.lineAt(view.posAtDOM(dom))
      const conflict = conflictsOf(view.state.doc).find((found) => found[this.side] === number)
      if (conflict) settle(view, conflict, keep)
      view.focus()
    }
    const root = createRoot(dom)
    roots.set(dom, root)
    root.render(
      <>
        <Button size="xs" onPress={then(this.side)}>
          Use this
        </Button>
        {this.side === 'mine' && (
          <Button size="xs" onPress={then('both')}>
            Keep both
          </Button>
        )}
      </>,
    )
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
const mark = { mine: line('cm-conflictMarker cm-conflictMine'), between: line('cm-conflictMarker'), theirs: line('cm-conflictMarker cm-conflictTheirs') }
const side = { mine: line('cm-conflictMine'), theirs: line('cm-conflictTheirs') }
const buttons = { mine: Decoration.widget({ widget: new Buttons('mine'), side: 1 }), theirs: Decoration.widget({ widget: new Buttons('theirs'), side: 1 }) }

function drawn({ doc, readOnly }: EditorState): DecorationSet {
  const all: Range<Decoration>[] = []
  for (const { mine, between, theirs } of conflictsOf(doc)) {
    for (let at = mine; at <= theirs; at++) {
      const look = at === mine ? mark.mine : at === between ? mark.between : at === theirs ? mark.theirs : at < between ? side.mine : side.theirs
      all.push(look.range(doc.line(at).from))
    }
    if (!readOnly) all.push(buttons.mine.range(doc.line(mine).to), buttons.theirs.range(doc.line(theirs).to))
  }
  return Decoration.set(all, true)
}

const field = StateField.define<DecorationSet>({
  create: drawn,
  update: (found, tr) => (tr.docChanged || tr.startState.readOnly !== tr.state.readOnly ? drawn(tr.state) : found),
  provide: (self) => EditorView.decorations.from(self),
})

const look = EditorView.theme({
  '.cm-conflictMine': { backgroundColor: color.okSoft },
  '.cm-conflictTheirs': { backgroundColor: color.accentSoft },
  '.cm-conflictMarker, .cm-conflictMarker *': { color: color.ink3 },
  '.cm-conflictButtons': { display: 'inline-flex', gap: '4px', marginLeft: '12px', verticalAlign: 'middle', fontFamily: font.ui },
})

/** Colors both versions of each conflict in the text, with buttons that settle it. */
export const conflicts: Extension = [field, look]
