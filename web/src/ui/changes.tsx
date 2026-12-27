/** What changed in the files of an editor: marks beside the lines, buttons on each change, and commands that open and close them. */
import { foldedRanges, unfoldEffect } from '@codemirror/language'
import { searchPanelOpen } from '@codemirror/search'
import { type EditorState, type Extension, type Range, RangeSet, StateEffect, StateField } from '@codemirror/state'
import { type BlockInfo, Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType } from '@codemirror/view'
import { createRoot, type Root } from 'react-dom/client'

import { changesOf, changeStarts, type ShownChange } from '../lib/buffer-edit'
import { isOneFile, openChanges, sectionsIn, settle } from '../lib/multibuffer'
import { defineJump } from '../lib/vim'
import { IconButton } from './button'
import { Undo, X } from './icons'
import { color, motion, radius } from './tokens.stylex'

type Kind = 'added' | 'changed' | 'removed' | 'removedBelow' | 'hidden' | 'openAdded' | 'openRemoved'

class Bar extends GutterMarker {
  readonly kind: Kind
  constructor(kind: Kind) {
    super()
    this.kind = kind
  }
  eq(other: Bar) {
    return other.kind === this.kind
  }
  toDOM() {
    const bar = document.createElement('div')
    bar.className = `cm-change cm-change-${this.kind}`
    return bar
  }
}

const shownIn = (state: EditorState): ShownChange[] => state.field(sectionsIn).flatMap((section) => (section.isClosed ? [] : changesOf(section)))

function mark(state: EditorState): RangeSet<GutterMarker> {
  const found: Range<GutterMarker>[] = []
  for (const { change, from, to, lines, isBelow } of shownIn(state)) {
    if (!change.isOpen && lines.from === lines.to) {
      found.push(new Bar(isBelow ? 'removedBelow' : 'removed').range(from))
      continue
    }
    const removed = change.isOpen ? change.removed.length : 0
    let index = 0
    for (let at = from; at <= to; at = state.doc.lineAt(at).to + 1, index++) {
      const kind = change.isOpen ? (index < removed ? 'openRemoved' : 'openAdded') : index < lines.old_to - lines.old_from ? 'changed' : 'added'
      found.push(new Bar(kind).range(at))
    }
  }
  return RangeSet.of(found, true)
}

/** The bar beside each line that changed. */
export const bars = StateField.define<RangeSet<GutterMarker>>({
  create: mark,
  update: (shown, tr) => (tr.startState.field(sectionsIn) === tr.state.field(sectionsIn) ? shown : mark(tr.state)),
})

/** The first closed change that a folded line hides. */
function hiddenIn(state: EditorState, { from, to }: BlockInfo) {
  const { to: end } = state.doc.lineAt(from)
  return to > end ? shownIn(state).find((shown) => shown.from > end && shown.from <= to) : undefined
}

/** A bar for a folded line that has changes hidden in it, unless it has one of its own. */
export function hiddenBar({ state }: EditorView, line: BlockInfo): GutterMarker | null {
  let hasOwn = false
  state.field(bars).between(line.from, line.from, (_from, _to, bar) => void (hasOwn ||= bar instanceof Bar && !bar.kind.startsWith('removed')))
  return !hasOwn && hiddenIn(state, line) ? new Bar('hidden') : null
}

const setPointed = StateEffect.define<number | null>()
/** Where the change starts whose buttons are shown: the one under the pointer, or that was just opened. */
const pointed = StateField.define<number | null>({
  create: () => null,
  update(old, tr) {
    const effect = tr.effects.find((e) => e.is(setPointed))
    return effect ? effect.value : tr.docChanged ? null : old
  },
  provide: (field) => EditorView.decorations.compute([field], (state) => {
    const from = state.field(field)
    return from === null ? Decoration.none : Decoration.set(Decoration.line({ class: 'cm-change-pointed' }).range(from))
  }),
})

const keyOf = ({ path, lines }: ShownChange) => `${path}\n${lines.from}\n${lines.old_from}`

/** What was just typed can have made it another change. */
function settleFirst(view: EditorView) {
  const settled = settle(view.state)
  if (settled) view.dispatch(settled)
}

/** Opens or closes these, and leaves the others as they are. */
function toggle(view: EditorView, some: ShownChange[]) {
  settleFirst(view)
  const isOpen = !some.every(({ change }) => change.isOpen)
  const keys = new Set(some.map(keyOf))
  view.dispatch(openChanges(view.state, ({ file }, change) => (keys.has(keyOf({ path: file.path, lines: change.lines } as ShownChange)) ? isOpen : change.isOpen)))
  const now = shownIn(view.state).filter((shown) => keys.has(keyOf(shown)))
  const effects: StateEffect<unknown>[] = []
  if (isOpen) {
    const folds = new Map<number, number>()
    for (const { from, to } of now) foldedRanges(view.state).between(from, to, (start, end) => void (start < to && end >= from && folds.set(start, end)))
    for (const [from, to] of folds) effects.push(unfoldEffect.of({ from, to }))
    if (now.length === 1) effects.push(setPointed.of(now[0].from))
  }
  if (effects.length > 0) view.dispatch({ effects })
  view.focus()
}

/** The change that the cursor's line is part of, or else the removed lines right above and below it. */
export function toggleChangeAtCursor(view: EditorView) {
  const { doc, selection } = view.state
  const { from, to, number } = doc.lineAt(selection.main.head)
  const all = shownIn(view.state)
  const below = number < doc.lines ? doc.line(number + 1).from : -1
  const isRemoval = ({ lines }: ShownChange) => lines.from === lines.to
  const isBeside = (shown: ShownChange) => (shown.change.isOpen ? shown.to + 1 === from || shown.from === below : shown.from === from || (shown.from === below && !shown.isBelow))
  const own = all.find((shown) => (shown.change.isOpen || !isRemoval(shown)) && shown.from <= from && to <= shown.to)
  const some = own ? [own] : all.filter((shown) => isRemoval(shown) && isBeside(shown))
  if (some.length > 0) toggle(view, some)
  return some.length > 0
}

/** Opens every change, or closes them all if they are open. */
export function toggleAllChanges(view: EditorView) {
  const all = shownIn(view.state)
  if (all.length > 0) toggle(view, all)
  return true
}

/** For Escape, where changes are closed at first. Find is closed before them. */
export function closeOpenChanges(view: EditorView) {
  if (!view.state.facet(isOneFile) || searchPanelOpen(view.state)) return false
  const open = shownIn(view.state).filter(({ change }) => change.isOpen)
  if (open.length > 0) toggle(view, open)
  return open.length > 0
}

/** Opens or closes the change that a bar stands for. */
export function toggleAtBar(view: EditorView, line: BlockInfo, bar: Element) {
  const all = shownIn(view.state)
  const isBelow = bar.matches('.cm-change-removedBelow')
  const isRemoved = isBelow || bar.matches('.cm-change-removed')
  const found = bar.matches('.cm-change-hidden')
    ? hiddenIn(view.state, line)
    : all.find((shown) => shown.from <= line.from && line.from <= shown.to && isRemoved === (!shown.change.isOpen && shown.lines.from === shown.lines.to) && shown.isBelow === isBelow)
  if (found) toggle(view, [found])
  return !!found
}

/** Puts the cursor on the closest change after or before its line, in any of the files shown, going around at the end. */
const goToChange = (by: 1 | -1) => (view: EditorView) => {
  const { doc, selection } = view.state
  const here = doc.lineAt(selection.main.head).from
  const starts = changeStarts(view.state.field(sectionsIn))
  const at = by > 0 ? (starts.find((start) => start > here) ?? starts[0]) : (starts.findLast((start) => start < here) ?? starts.at(-1))
  if (at === undefined) return false
  view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }), userEvent: 'select' })
  return true
}
export const nextChange = goToChange(1)
export const previousChange = goToChange(-1)
defineJump(']c', nextChange)
defineJump('[c', previousChange)

export type TakeBack = { label: string; run: (view: EditorView, change: ShownChange) => void }
const roots = new WeakMap<HTMLElement, Root>()

/** Lies over the end of an open change's first line. */
class Buttons extends WidgetType {
  private readonly key: string
  private readonly takeBack: TakeBack | null
  constructor(key: string, takeBack: TakeBack | null) {
    super()
    this.key = key
    this.takeBack = takeBack
  }
  eq(other: Buttons) {
    return other.key === this.key && other.takeBack === this.takeBack
  }
  toDOM(view: EditorView) {
    const dom = document.createElement('span')
    dom.className = 'cm-changeButtons'
    dom.setAttribute('role', 'group')
    dom.setAttribute('aria-label', 'Change')
    // The editor leaves keys pressed on these buttons alone.
    dom.addEventListener('keydown', (event) => event.key === 'Escape' && closeOpenChanges(view))
    const then = (act: (change: ShownChange) => void) => () => {
      settleFirst(view)
      const change = shownIn(view.state).find((shown) => keyOf(shown) === this.key)
      if (change) act(change)
      view.focus()
    }
    const root = createRoot(dom)
    roots.set(dom, root)
    const { takeBack } = this
    root.render(
      <>
        {takeBack && (
          <IconButton label={takeBack.label} size="xs" onPress={then((change) => takeBack.run(view, change))}>
            <Undo />
          </IconButton>
        )}
        <IconButton label="Close" size="xs" onPress={then((change) => toggle(view, [change]))}>
          <X />
        </IconButton>
      </>,
    )
    return dom
  }
  ignoreEvent() {
    return true
  }
  /** The cursor goes at the end of the text, not beside the buttons. */
  coordsAt(dom: HTMLElement) {
    const text = document.createRange()
    text.setStart(dom.parentElement!, 0)
    text.setEndBefore(dom)
    const end = [...text.getClientRects()].at(-1)
    return end ? { left: end.right, right: end.right, top: end.top, bottom: end.bottom } : null
  }
  destroy(dom: HTMLElement) {
    // Later, as React may be the one that is drawing now.
    queueMicrotask(() => roots.get(dom)?.unmount())
  }
}

const bar = { position: 'absolute', insetBlock: '0', left: '0', width: '6px', zIndex: '1' }
const look = EditorView.theme({
  '.cm-change': { ...bar, transition: `width ${motion.quick}`, cursor: 'pointer' },
  // Easier to hit than the bar itself.
  '.cm-change::after': { content: '""', position: 'absolute', insetBlock: '0', left: '0', width: '16px' },
  '.cm-change:hover': { width: '8px' },
  '.cm-change-added, .cm-change-openAdded': { backgroundColor: color.diffAdded },
  '.cm-change-changed, .cm-change-hidden': { backgroundColor: color.diffEdited },
  '.cm-change-openRemoved': { backgroundImage: `linear-gradient(0deg, transparent 50%, ${color.diffDeleted} 50%)`, backgroundSize: '2px 2px' },
  '.cm-change-removed, .cm-change-removedBelow': { width: '12px', height: '4px', backgroundColor: color.diffDeleted },
  '.cm-change-removed:hover, .cm-change-removedBelow:hover': { width: '16px' },
  '.cm-change-removed::after, .cm-change-removedBelow::after': { insetBlock: '-5px' },
  '.cm-change-removed': { insetBlock: '-2px auto' },
  '.cm-change-removedBelow': { insetBlock: 'auto 0' },
  '.cm-line:has(> .cm-changeButtons)': { position: 'relative' },
  '.cm-changeButtons': { position: 'absolute', top: 'calc((1lh - 20px) / 2)', right: '2px', display: 'flex', borderRadius: radius.inner, backgroundColor: color.panel, opacity: '0' },
  '.cm-change-pointed .cm-changeButtons, .cm-changeButtons:focus-within': { opacity: '1' },
  '@media (hover: none)': { '.cm-changeButtons': { opacity: '1' } },
})

/** `takeBack` is what the button does that takes a change back, if there is one for a file. */
export const changes = (takeBack: (change: ShownChange, state: EditorState) => TakeBack | null): Extension => [
  bars,
  pointed,
  look,
  EditorView.decorations.compute([sectionsIn], (state) =>
    Decoration.set(shownIn(state).filter(({ change, path }) => change.isOpen && state.field(sectionsIn).some(({ file }) => file.path === path && file.kind !== 'deleted')).map((shown) => Decoration.widget({ widget: new Buttons(keyOf(shown), takeBack(shown, state)), side: 1 }).range(state.doc.lineAt(shown.from).to)), true),
  ),
  ViewPlugin.define(() => ({}), {
    eventHandlers: {
      mousemove({ target }, view) {
        const line = target instanceof Element && target.closest('.cm-line')
        if (!line) return
        const pos = view.posAtDOM(line)
        const from = shownIn(view.state).find((shown) => shown.change.isOpen && shown.from <= pos && pos <= shown.to)?.from ?? null
        if (from !== view.state.field(pointed)) view.dispatch({ effects: setPointed.of(from) })
      },
      mouseleave(_, view) {
        if (view.state.field(pointed) !== null) view.dispatch({ effects: setPointed.of(null) })
      },
    },
  }),
]
