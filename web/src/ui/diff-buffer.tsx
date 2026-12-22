import { codeFolding, foldedRanges, foldEffect, foldKeymap, unfoldEffect } from '@codemirror/language'
import { defaultKeymap } from '@codemirror/commands'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, type Extension, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, drawSelection, EditorView, gutter, GutterMarker, gutterLineClass, highlightActiveLine, keymap, WidgetType } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { vim } from '@replit/codemirror-vim'
import * as stylex from '@stylexjs/stylex'
import { diffArrays } from 'diff'
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { type BufferFile, type BufferLine, linesOf, quietRuns } from '@/lib/diff-buffer'
import { Jumps } from '@/lib/jumps'
import { typstSyntax } from '@/lib/typst-syntax'
import { codeColors, codeTheme } from './code-theme'
import { readOnlyText } from './read-only'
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

type Section = { file: BufferFile; lines: BufferLine[]; from: number }
type Built = { sections: Section[]; text: string }

/** One text with every file's lines in it, one file after another. */
function build(files: BufferFile[], isCollapsed: (path: string) => boolean): Built {
  const sections: Section[] = []
  const all: string[] = []
  let from = 0
  for (const file of files) {
    const lines = isCollapsed(file.path) ? [{ kind: 'note' as const, text: '', words: [] }] : linesOf(file)
    sections.push({ file, lines, from })
    for (const { text } of lines) {
      all.push(text)
      from += text.length + 1
    }
  }
  return { sections, text: all.join('\n') }
}

const endOf = ({ lines, from }: Section) => from + lines.reduce((sum, { text }) => sum + text.length + 1, 0) - 1

/** The files that look the same in both, as pairs of indexes in order. */
function kept(old: Section[], next: Section[]) {
  const isSame = (a: Section, b: Section) =>
    a.file.path === b.file.path && a.lines.length === b.lines.length && a.lines.every(({ kind, text }, n) => kind === b.lines[n].kind && text === b.lines[n].text)
  const pairs: [number, number][] = []
  let last = -1
  next.forEach((section, j) => {
    const i = old.findIndex((other, i) => i > last && isSame(other, section))
    if (i < 0) return
    pairs.push([i, j])
    last = i
  })
  return pairs
}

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
    const parts = diffArrays(before, lines, { timeout: 100 }) ?? [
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

type Drawn = { decorations: DecorationSet; rows: Map<number, BufferLine>; gutters: ReturnType<typeof gutterRows>; sections: Section[] }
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

function draw({ sections }: Built, headerOf: (path: string) => HTMLElement): Drawn {
  const found: { from: number; to: number; value: Decoration }[] = []
  const add = (from: number, to: number, value: Decoration) => found.push({ from, to, value })
  const rows = new Map<number, BufferLine>()
  for (const section of sections) {
    add(section.from, section.from, Decoration.widget({ widget: new HeaderWidget(headerOf(section.file.path)), block: true, side: -1 }))
    let pos = section.from
    for (const line of section.lines) {
      rows.set(pos, line)
      if (line.kind !== 'same') add(pos, pos, lineLooks[line.kind])
      for (const { from, to } of line.words) if (from < to) add(pos + from, pos + to, word)
      pos += line.text.length + 1
    }
    if (section.file.path.endsWith('.typ')) {
      colorSide(section, 'added', add)
      colorSide(section, 'removed', add)
    }
  }
  return { decorations: Decoration.set(found.map(({ from, to, value }) => value.range(from, to)), true), rows, gutters: gutterRows(rows), sections }
}

/** The unchanged runs of these sections, as folds. */
function foldsOf(sections: Section[]) {
  return sections.flatMap(({ lines, from }) => {
    const starts: number[] = []
    let pos = from
    for (const { text } of lines) {
      starts.push(pos)
      pos += text.length + 1
    }
    return quietRuns(lines).map(({ first, last }) => foldEffect.of({ from: starts[first], to: starts[last] + lines[last].text.length }))
  })
}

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

const numbers = gutter({
  class: 'cm-diff-numbers',
  lineMarker(view, { from }) {
    const line = view.state.field(drawn)?.rows.get(from)
    return line?.number === undefined ? null : new NumberMarker(line)
  },
  lineMarkerChange: (update) => update.startState.field(drawn) !== update.state.field(drawn),
  initialSpacer: () => new NumberMarker({ kind: 'same', text: '', number: 999, words: [] }),
})

function foldsIn(state: EditorState, from: number, to: number) {
  const found: { from: number; to: number }[] = []
  foldedRanges(state).between(from, to, (from, to) => void found.push({ from, to }))
  return found
}

// A fold only opens by itself for a cursor strictly inside it, which a match at its end doesn't have.
const showMatches = EditorState.transactionExtender.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select.search')) return null
  const { from, to } = tr.selection.main
  return { effects: foldsIn(tr.startState, from, to).filter((fold) => fold.from < to && fold.to > from).map((fold) => unfoldEffect.of(fold)) }
})

type Props = {
  label: string
  files: BufferFile[]
  /** Brings a file into view; a new object each time, even for the same file. */
  jump?: { path: string }
  collapsed?: Set<string>
  /** Said when someone types. */
  readOnly: string
  vimKeys?: boolean
  header: (file: BufferFile) => ReactNode
  /** Shown between a file's header and its text. */
  below?: (file: BufferFile) => ReactNode
}

const none = new Set<string>()

/** Every file's changes as one text to read, with one cursor, selection and search through all of it. */
export function DiffBuffer({ label, files, jump, collapsed = none, readOnly, vimKeys = false, header, below }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const [vimMode] = useState(() => new Compartment())
  const [headers] = useState(() => new Map<string, HTMLElement>())
  const [stuck, setStuck] = useState<{ path: string; shift: number } | null>(null)
  const isHeld = useRef(false)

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

  function reveal(editor: EditorView) {
    const section = isHeld.current && editor.state.field(drawn)?.sections.find((s) => s.file.path === jump?.path)
    // Not the editor's own `scrollIntoView`, which goes to the text, past what is below the header.
    if (section) editor.scrollDOM.scrollTop = editor.lineBlockAt(section.from).top
  }

  const jumped = useEffectEvent(reveal)

  const extensions = useEffectEvent((): Extension => [
    readOnlyText(readOnly),
    // Or it would drop the carriage returns that the positions here count.
    EditorState.lineSeparator.of('\n'),
    EditorView.scrollMargins.of(() => ({ top: HEADER })),
    vimMode.of(vimKeys ? vim() : []),
    drawn,
    numbers,
    folding,
    showMatches,
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorState.allowMultipleSelections.of(true),
    keymap.of([...defaultKeymap, ...searchKeymap, ...foldKeymap]),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': label }),
    codeTheme,
    look,
    EditorView.updateListener.of((update) => {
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

  useEffect(() => {
    view.current?.dispatch({ effects: vimMode.reconfigure(vimKeys ? vim() : []) })
  }, [vimKeys, vimMode])

  const show = useEffectEvent((editor: EditorView) => {
    const old = editor.state.field(drawn)?.sections ?? []
    const built = build(files, (path) => collapsed.has(path))
    const keep = kept(old, built.sections)
    // The files that are the same keep what was unfolded in them; the others are folded anew.
    const [isOldKept, isKept] = [new Set(keep.map(([i]) => i)), new Set(keep.map(([, j]) => j))]
    const stale = old.filter((_, i) => !isOldKept.has(i)).flatMap((section) => foldsIn(editor.state, section.from, endOf(section)))
    if (stale.length > 0) editor.dispatch({ effects: stale.map((fold) => unfoldEffect.of(fold)) })

    const changes = editor.state.changes(lineChanges(old, built.sections))
    // At the start of a line, a cursor or the beginning of a selection stays with that line when others come above it.
    const { doc, selection } = editor.state
    const to = (pos: number, other: number) => changes.mapPos(pos, pos <= other && pos < doc.length && pos === doc.lineAt(pos).from ? 1 : -1)
    const ranges = selection.ranges.map(({ anchor, head }) => {
      const [a, h] = [to(anchor, head), to(head, anchor)]
      // All that was selected was replaced.
      return (h - a) * (head - anchor) < 0 ? EditorSelection.cursor(h) : EditorSelection.range(a, h)
    })
    const cursor = ranges[selection.mainIndex].head
    const folds = foldsOf(built.sections.filter((_, j) => !isKept.has(j))).filter(({ value }) => cursor <= value.from || cursor >= value.to)
    editor.dispatch({ changes, selection: EditorSelection.create(ranges, selection.mainIndex), effects: [setDrawn.of(draw(built, headerOf)), ...folds] })
    reveal(editor)
    stick(editor)
  })
  useEffect(() => {
    if (view.current) show(view.current)
  }, [files, collapsed])

  useEffect(() => {
    isHeld.current = true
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
