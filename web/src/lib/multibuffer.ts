/** Many files as one text to read and edit: what an editor's state holds of them, and what a change to it does. */
import { ensureSyntaxTree, foldedRanges, foldEffect, indentUnit, unfoldEffect } from '@codemirror/language'
import { ChangeSet, EditorSelection, EditorState, Facet, MapMode, type SelectionRange, StateEffect, StateField, type Text, Transaction, type TransactionSpec } from '@codemirror/state'
import { type DecorationSet, EditorView } from '@codemirror/view'
import type * as Y from 'yjs'

import { afterEdit, applyEdits, closedIn, type Edit, editBetween, editIn, editInPlace, endOf, excerptsIn, type Fold, foldsAfter, foldsOver, isEdge, isSameFile, isSameSource, moverBetween, moveThrough, type Place, placeAt, placeOfLine, positionOf, removedAt, removedPosition, type Section, sectionAt, sectionOf, sectionsBetween, sectionsOf, shownLines, wholeEdits, withOpen } from './buffer-edit'
import { compareParts } from './compare'
import { type BufferFile, type BufferLine, type Change as FileChange, liveTextOf, type Source, sourceOf } from './diff-buffer'
import { partsAfter } from './excerpts'
import { sayAtCursor } from './read-only'
import { isChangingLines, isRedrawn, type Typed, typed } from './redrawn'
import { foldOfSection } from './typst-folding'
import { typstSyntax, typstTokens } from './typst-syntax'
import type { UndoAcross } from './undo'
import { isSameText, type Left, offsetIn, type Point, pointIn, type ShownText } from './view'

const setSections = StateEffect.define<Section[]>()
/** Whether this shows one file by itself, which starts with its changes closed and has nothing folded. */
export const isOneFile = Facet.define<boolean, boolean>({ combine: ([is]) => !!is })
/** The files, and where each is in the text. */
export const sectionsIn = StateField.define<Section[]>({
  create: () => [],
  update: (old, tr) => tr.effects.find((e) => e.is(setSections))?.value ?? old,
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
  // A removed line or a closed file's isn't the same as a current one with its text.
  const signs: Partial<Record<BufferLine['kind'], string>> = { removed: '-', file: '/' }
  const linesIn = (section: Section) => section.lines.map(({ kind, text }) => `${signs[kind] ?? '+'}${text}\n`)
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
    const match = old.findIndex((s, n) => n >= i && isSameFile(s.file, section.file))
    const lines = linesIn(section)
    if (match < 0) {
      replace(at, at, textIn(lines))
      continue
    }
    drop(match)
    const before = linesIn(old[i])
    let done = 0
    const skip = (until: number) => {
      at += textIn(before.slice(done, until)).length
      done = until
    }
    for (const { fromA, toA, fromB, toB } of compareParts(before, lines)) {
      skip(fromA)
      replace(at, at + textIn(before.slice(fromA, toA)).length, textIn(lines.slice(fromB, toB)))
      skip(toA)
    }
    skip(before.length)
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

/** The change without what stays the same at both of its ends, so that places in it are kept. */
function trimmed(doc: Text, { from, to, insert }: Change): Change {
  const { at, remove, insert: next } = editBetween(doc.sliceString(from, to), insert)
  return { from: from + at, to: from + at + remove, insert: next }
}

/** Whether a section is folded under its heading, and not a run of unchanged lines. */
const isUnderHeading = ({ doc }: EditorState, { from }: Fold) => from > doc.lineAt(from).from

/** Shows `files` in place of what is there. `move` says where each end of the selection goes, if it isn't where the text around it goes; `isEnd` is for the end of selected whole lines. `edit` is what was done to the text, if that is known: which of two equal lines is new can't be told by comparing. */
function redraw(state: EditorState, files: BufferFile[], move: (pos: number, isEnd: boolean) => Place | null, { selection = state.selection, sourceNow = sourceOf, edit = null as Change | null, closed = closedIn(state.field(sectionsIn)), sections = null as Section[] | null } = {}): TransactionSpec {
  const old = state.field(sectionsIn)
  // Only the shared text knows where the ends of its excerpts are after typing.
  const isGuess = ({ source }: Section) => sourceNow !== sourceOf && source !== undefined && source.parts !== 'all'
  const next = (sections ?? sectionsOf(files, old, sourceNow, closed, !state.facet(isOneFile))).map((section) => (isGuess(section) ? { ...section, isTyped: true } : section))
  const compared = ChangeSet.of(lineChanges(old, next).map((change) => trimmed(state.doc, change)), state.doc.length)
  const edited = edit && ChangeSet.of(edit, state.doc.length)
  const changes = edited?.newLength === compared.newLength && edited.apply(state.doc).eq(compared.apply(state.doc)) ? edited : compared

  // Those under headings go along with the text by themselves.
  const runs = foldsIn(state, 0, state.doc.length).filter((fold) => !isUnderHeading(state, fold))
  const folded = runs.map(({ from, to }) => ({ from: changes.mapPos(from, 1), to: changes.mapPos(to, -1) })).filter(({ from, to }) => from < to)
  const folds = state.facet(isOneFile) ? [] : foldsAfter(old, next, runs)
  const isIn = (some: Fold[], { from, to }: Fold) => some.some((f) => f.from === from && f.to === to)
  const to = (pos: number, other: number) => {
    const at = Math.min(pos, state.doc.length)
    const was = sectionAt(old, at)
    const is = was && sectionOf(next, was.file.path)
    // Opened or closed, which leaves nothing of the line it was in.
    if (is && !was.isClosed !== !is.isClosed) return is.from
    const isStart = at < state.doc.length && at === state.doc.lineAt(at).from
    // A selection of whole lines ends with the last one's line break, so lines added after that stay out of it.
    const isEnd = isStart && pos > other
    const place = move(pos, isEnd)
    // At the start of a line, it stays with that line when others come above it.
    const shown = place && positionOf(next, place)
    if (shown !== null) return shown
    const lastLine = isEnd ? changes.mapPos(at - 1, -1, MapMode.TrackAfter) : null
    if (lastLine !== null) return Math.min(changes.apply(state.doc).lineAt(lastLine).to + 1, changes.newLength)
    return changes.mapPos(at, isStart && !isEnd ? 1 : -1)
  }
  const ranges = selection.ranges.map(({ anchor, head }) => {
    const [a, h] = [to(anchor, head), to(head, anchor)]
    // All that was selected was replaced.
    return (h - a) * (head - anchor) < 0 ? EditorSelection.cursor(h) : EditorSelection.range(a, h)
  })
  const { head } = ranges[selection.mainIndex]
  const moved = EditorSelection.create(ranges, selection.mainIndex)
  return {
    changes,
    // Setting it closes completions, so not when it stays where it is.
    selection: moved.eq(state.selection.map(changes)) ? undefined : moved,
    effects: [
      setSections.of(next),
      ...folded.filter((f) => !isIn(folds, f)).map((f) => unfoldEffect.of(f)),
      ...folds.filter((f) => !isIn(folded, f) && (head <= f.from || head >= f.to)).map((f) => foldEffect.of(f)),
    ],
    annotations: isRedrawn.of(true),
  }
}

/** Follows a place in a file to where it is in the text that file has now. `known` says how places move in some of them. */
function follow(sections: Section[], files: BufferFile[], known: [path: string, move: (offset: number) => number][] = []) {
  const movers = new Map(known)
  return (pos: number, isEnd: boolean) => {
    const place = isEnd ? null : placeAt(sections, pos)
    const section = place && sectionOf(sections, place.path)
    const old = section?.source
    const file = section && files.find((f) => isSameFile(section.file, f))
    const now = file && sourceOf(file)
    if (!place || !old || !now) return null
    const mover = movers.get(place.path) ?? moverBetween(old.text, now.text)
    movers.set(place.path, mover)
    return { ...place, offset: mover(place.offset) }
  }
}

/** With more changes at once than this, as in replacing everywhere, the files are compared again right away: drawing each change in place takes longer. */
const MOST_IN_PLACE = 50

const NOT_HERE = "Removed lines can't be changed"

/** Why typing in this file does nothing. */
function whyNot({ file, isClosed }: Partial<Section> = {}) {
  if (isClosed) return 'Open this file to change it'
  if (!file?.canEdit) return "This can't be changed"
  if (file.kind === 'note') return 'Press Edit file to change this'
  return liveTextOf(file) ? NOT_HERE : 'Still connecting. Try again in a moment'
}

/** Turns what is typed in the buffer into edits of the files it shows. */
export const editing = EditorState.transactionFilter.of(asEdits)
function asEdits(tr: Transaction): TransactionSpec | readonly TransactionSpec[] {
  if (!tr.docChanged || tr.annotation(isRedrawn)) return tr
  const sections = tr.startState.field(sectionsIn)
  const { head } = tr.startState.selection.main

  const changes: { from: number; to: number; insert: string; start: number; end: number; edits: { path: string; edit: Edit }[] }[] = []
  const lastEdits = new Map<string, Edit>()
  const isReplacingAll = tr.isUserEvent('input.replace.all')
  let isBetweenExcerpts = false
  let isClipped = false
  let connecting: Section | undefined
  tr.changes.iterChanges((from, to, start, end, inserted) => {
    // The line break before the first line of an excerpt only keeps it apart from the one above.
    const isBetween = to === from + 1 && isEdge(sections, to)
    if (isBetween && head === to && !isReplacingAll) isBetweenExcerpts = true
    const insert = inserted.toString()
    let left = insert
    const edits: { path: string; edit: Edit }[] = []
    const { doc } = tr.startState
    const [first] = excerptsIn(sections, from, to)
    // Emptying lines leaves one to type in, which has to be above a closed file that stays between them.
    // Up to the start of an empty line, that line isn't selected.
    const isToLineEnd = to === doc.lineAt(to).to && (tr.annotation(isChangingLines) || to > doc.lineAt(to).from)
    const isLeavingLine = !insert && from === doc.lineAt(from).from && isToLineEnd && sections.some((s) => s.isClosed && s.from > from && s.from <= to)
    for (const excerpt of isBetween && isReplacingAll ? [] : excerptsIn(sections, from, to)) {
      const { file } = excerpt.section
      const { path } = file
      const end = !isLeavingLine ? to : excerpt.from === first.from ? Math.min(to, excerpt.to) : to + 1
      const whole = editIn(excerpt, from, end, left, end === to && excerpt.to === doc.length)
      if (!liveTextOf(file)) {
        if (whole && file.canEdit) connecting = excerpt.section
        continue
      }
      // On both sides of a removed line is the same line break.
      const edit = whole && afterEdit(whole, lastEdits.get(path))
      if (edit !== whole || isLeavingLine) isClipped = true
      if (!edit) continue
      edits.push({ path, edit })
      lastEdits.set(path, edit)
      left = ''
    }
    changes.push({ from, to, insert, start, end, edits: left ? [] : edits })
  }, true)
  if (isBetweenExcerpts) return []
  // All of it or nothing, as people don't see which files have connected.
  if (connecting && !isReplacingAll) return { effects: sayAtCursor(whyNot(connecting)) }
  if (tr.isUserEvent('move.line')) {
    // It would trade places with a line of the excerpt beside it.
    const isAcross = (starts: number[]) => changes.some(({ from, to }) => starts.some((start) => from < start && start <= to))
    if (isAcross(sections.map(({ from }) => from))) return { effects: sayAtCursor("Lines can't be moved to another file") }
    if (isAcross(excerptsIn(sections, 0, tr.startState.doc.length).map(({ from }) => from))) return { effects: sayAtCursor("Lines can't be moved past lines that aren't shown") }
  }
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
  if (!tr.isUserEvent('move.line') && kept.length > 0 && kept.length < changes.length) {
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
    const section = sectionAt(sections, head)
    const effects = sayAtCursor(whyNot(section))
    // Replace goes on to the next match.
    return tr.isUserEvent('input.replace') ? { effects, selection: tr.newSelection.map(tr.changes.invertedDesc), scrollIntoView: true } : { effects }
  }

  // From the end on, so that each edit's place still counts for the ones after it.
  const byFile = new Map<string, Edit[]>()
  for (const { edits } of changes.toReversed()) {
    for (const { path, edit } of edits.toReversed()) {
      if (!byFile.has(path)) byFile.set(path, [])
      byFile.get(path)!.push(edit)
    }
  }
  const sourceNow = ({ file, source }: Section): Source => {
    const edits = byFile.get(file.path) ?? []
    const text = applyEdits(source?.text ?? '', edits)
    return { text, parts: partsAfter(text, source?.parts ?? 'all', edits) }
  }
  const effect = typed.of([...byFile].map(([path, edits]) => ({ path, edits })))

  let inPlace: Section[] | null = isClipped || changes.length > MOST_IN_PLACE ? null : sections
  for (const { from, to, insert, edits } of inPlace ? changes.toReversed() : []) {
    const section = edits.length === 1 && sectionOf(sections, edits[0].path)
    inPlace = section && inPlace ? editInPlace(inPlace, from, to, insert, sourceNow(section)) : null
  }
  if (inPlace) return [tr, { effects: [setSections.of(inPlace), effect] }]
  // It would move the removed line instead, into the text.
  const isInTheWay = () => isClipped || !changes.every(({ from, to, insert, edits }) => edits.length === 1 && editInPlace(sections, from, to, insert, { text: '', parts: 'all' }))
  if (tr.isUserEvent('move.line') && isInTheWay()) return { effects: sayAtCursor(NOT_HERE) }

  const sources = new Map(sections.map((section) => [section.file, section.source && sourceNow(section)]))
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
  const { effects, ...rest } = redraw(tr.startState, sections.map((s) => s.file), move, { selection: tr.newSelection, sourceNow: (file) => sources.get(file) })
  const event = tr.annotation(Transaction.userEvent)
  return { ...rest, effects: [...(effects as StateEffect<unknown>[]), effect], scrollIntoView: tr.scrollIntoView, userEvent: event }
}

/** The text of a range without its removed lines, unless there is nothing else in it: what is copied or changed is the files' text now. */
export function textBetween(state: EditorState, from: number, to: number): string {
  const all = state.sliceDoc(from, to)
  const sections = state.field(sectionsIn, false)
  if (!sections || !all.includes('\n')) return all
  const removed = sectionsBetween(sections, from, to).flatMap((section) => shownLines(section, 'before')).filter((line) => line.from < to && line.from + line.length >= from)
  const { doc } = state
  const count = doc.lineAt(to).from === to ? doc.lineAt(to).number - doc.lineAt(from).number : doc.lineAt(to).number - doc.lineAt(from).number + 1
  if (removed.length === 0 || removed.length === count) return all
  let text = ''
  let at = from
  for (const line of removed) {
    text += state.sliceDoc(at, Math.max(at, line.from))
    at = Math.min(line.from + line.length + 1, to)
  }
  text += state.sliceDoc(at, to)
  return all.endsWith('\n') ? text : text.replace(/\n$/, '')
}

/** What is cut or copied has no removed lines, unless only those were selected. */
export const copying = EditorView.clipboardOutputFilter.of((text, state) => {
  const ranges = state.selection.ranges.filter(({ empty }) => !empty)
  // Dragging takes only one of the selections.
  const dragged = ranges.length > 1 && ranges.find(({ from, to }) => state.sliceDoc(from, to) === text)
  const taken = dragged ? [dragged] : ranges
  return taken.length > 0 ? taken.map(({ from, to }) => textBetween(state, from, to)).join(state.lineBreak) : text
})

/** Like CodeMirror's own, which copies removed lines too. */
const copyLines = (isDown: boolean) => (view: EditorView) => {
  const { state } = view
  if (state.readOnly) return false
  const blocks: Fold[] = []
  for (const range of state.selection.ranges) {
    const [first, last] = [state.doc.lineAt(range.from), state.doc.lineAt(range.to)]
    // Up to the start of a line, that line isn't selected.
    const to = !range.empty && range.to === last.from ? last.from - 1 : last.to
    const before = blocks.at(-1)
    if (before && first.from <= before.to + 1) before.to = Math.max(before.to, to)
    else blocks.push({ from: first.from, to })
  }
  const copies = blocks.map(({ from, to }) => {
    const [first, last] = [state.doc.lineAt(from).number, state.doc.lineAt(to).number]
    const lines = Array.from({ length: last - first + 1 }, (_, i) => state.doc.line(first + i))
    const current = lines.filter(({ number }) => placeOfLine(state.field(sectionsIn), number))
    return current.length > 0 ? current : lines
  })
  const changes = state.changes(
    copies.map((lines) => {
      const text = lines.map((line) => line.text).join(state.lineBreak)
      return isDown ? { from: lines[0].from, insert: text + state.lineBreak } : { from: lines.at(-1)!.to, insert: state.lineBreak + text }
    }),
  )
  // The copy goes beside the current lines, so a selection of those can't reach past them. One in only removed lines stays there.
  const ranges = state.selection.ranges.map((range) => {
    const lines = copies[blocks.findLastIndex(({ from }) => from <= range.from)]
    const own = lines.filter(({ number, from, to }) => (range.empty ? from <= range.to : from < range.to) && to >= range.from && placeOfLine(state.field(sectionsIn), number))
    if (own.length === 0) return range
    const [{ from }, { to }] = [own[0], own.at(-1)!]
    // A copy above leaves the last line break selected, and one below goes before it.
    const inText = (pos: number) => (isDown && pos === to + 1 ? pos : Math.min(Math.max(pos, from), to))
    return EditorSelection.range(inText(range.anchor), inText(range.head))
  })
  view.dispatch({ changes, selection: EditorSelection.create(ranges, state.selection.mainIndex).map(changes, isDown ? 1 : -1), scrollIntoView: true, userEvent: 'input.copyline' })
  return true
}
export const copyLineUp = copyLines(false)
export const copyLineDown = copyLines(true)

/** The Typst file that a position is in, by itself: the lines around it here can be from another one or removed. Its syntax is read up to there, or to the end. */
export function typstFileAt(state: EditorState, pos: number, isWhole = false): { file: EditorState; path: string; offset: number } | null {
  const sections = state.field(sectionsIn)
  const line = state.doc.lineAt(pos)
  const start = placeOfLine(sections, line.number)
  if (!start?.path.endsWith('.typ')) return null
  const text = sectionOf(sections, start.path)?.source?.text ?? ''
  // What is being typed isn't in the sections yet.
  const end = text.indexOf('\n', start.offset)
  const doc = text.slice(0, start.offset) + line.text + (end < 0 ? '' : text.slice(end))
  const offset = start.offset + pos - line.from
  const file = EditorState.create({ doc, extensions: [typstSyntax, indentUnit.of(state.facet(indentUnit)), EditorState.tabSize.of(state.tabSize)] })
  ensureSyntaxTree(file, isWhole ? doc.length : offset, 100)
  // Only the next state has the syntax that was just read.
  return { file: file.update({}).state, path: start.path, offset }
}

export const typstData = EditorState.languageData.of((state, pos) => {
  const section = sectionAt(state.field(sectionsIn), pos)
  return section?.file.path.endsWith('.typ') ? [typstTokens] : []
})

function rangesIn(set: DecorationSet, from: number, to: number) {
  const found: Fold[] = []
  set.between(from, to, (from, to) => void found.push({ from, to }))
  return found
}
export const foldsIn = (state: EditorState, from: number, to: number) => rangesIn(foldedRanges(state), from, to)
/** The folds that hide some of a stretch, which those that end where it starts or start where it ends don't. */
export const foldsOnto = (state: EditorState, from: number, to: number) => foldsIn(state, from, to).filter((fold) => fold.from < to && fold.to > from)

// A fold only opens by itself for a cursor strictly inside it, which a match at its end doesn't have.
export const showMatches = EditorState.transactionExtender.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select.search')) return null
  const { from, to } = tr.selection.main
  return { effects: foldsOnto(tr.startState, from, to).map((fold) => unfoldEffect.of(fold)) }
})

/** The text of a section as it is now, if it has one. */
export const textIn = ({ file, isClosed }: Section): ShownText | null => ('now' in file && !isClosed ? file.now : null)

/** The text whose sections fold: the old one if the file was deleted. */
export const foldedTextIn = (section: Section): ShownText | null => (section.file.kind === 'deleted' && !section.isClosed ? section.file.before : textIn(section))

/** Whether any of a range is the line of a closed file, which is not part of any text. */
export const isInClosed = (state: EditorState, from: number, to: number) =>
  !!state.field(sectionsIn, false)?.some((section) => section.isClosed && from <= endOf(section) && Math.max(to, from + 1) > section.from)

/** Its text before the changes, or the one that isn't shown. */
const oldTextIn = ({ file }: Section) => ('before' in file ? file.before.id : 'id' in file ? file.id : undefined)

/** The place in a file's text that a position shows, or else in its old text. */
export function pointAt(sections: Section[], pos: number, side?: number): Point {
  const section = sectionAt(sections, pos)!
  if (section.isClosed) return { closed: section.file.path }
  const text = textIn(section)
  const place = text && placeAt(sections, pos)
  if (place) return pointIn(text, place.offset, side)
  return { ...(oldTextIn(section) ?? { path: section.file.path, commit: '' }), at: removedAt(section, pos) ?? 0 }
}

/** Null if it isn't there, or not yet. The line of its file if that is closed. */
export function posOf(sections: Section[], point: Point): number | null {
  if ('closed' in point) return sectionOf(sections, point.closed)?.from ?? null
  for (const section of sections) {
    const { path, isLoading } = section.file
    if (isLoading) continue
    const old = oldTextIn(section)
    if (!('document' in point) && old && isSameText(old, point)) return removedPosition(section, point.at)
    const text = 'now' in section.file ? section.file.now : null
    const offset = text && offsetIn(text, point)
    if (offset !== null) return positionOf(sections, { path, offset }) ?? section.from
  }
  return null
}

/** Folds what was folded in files that just came, and opens the rest of them. `selection` is where the cursors go. */
export function foldAsLeft(state: EditorState, folds: Left['folds'], came: Section[], selection = state.selection): StateEffect<Fold>[] {
  const sections = state.field(sectionsIn)
  /** As when others type while it is open: a section stays folded whole, unless that hides the cursor. */
  const underHeading = (shown: ShownText, section: Section, ends: Point[]) => {
    const { path, kind } = section.file
    const [from, to, heading, grownTo] = ends.map((end) => {
      const offset = offsetIn(shown, end)
      if (offset === null) return null
      return kind === 'deleted' ? removedPosition(section, offset) : positionOf(sections, { path, offset })
    })
    if (from === null || to === null || heading === null || grownTo === null || from >= to) return []
    const next = foldOfSection(state, heading, selection.ranges.some(({ head }) => head === to) ? to : grownTo) ?? { from, to }
    return next.from < next.to ? [foldEffect.of(next)] : []
  }
  return came.flatMap((section) => {
    const shown = foldedTextIn(section)
    const left = shown && folds.find(({ text }) => isSameText(text, shown.id))
    if (!left) return []
    const source = section.file.kind === 'deleted' ? section.file.before.text : (section.source?.text ?? '')
    const headings: StateEffect<Fold>[] = []
    const parts = left.folds.flatMap(({ from, to }) => {
      const [start, end] = [offsetIn(shown, from.inside), offsetIn(shown, to.inside)]
      if (start === null || end === null) return []
      if (start === 0 || source[start - 1] === '\n') return { from: start, to: end }
      headings.push(...underHeading(shown, section, [from.inside, to.inside, from.outside, to.outside]))
      return []
    })
    return [...foldsIn(state, section.from, endOf(section)).map((fold) => unfoldEffect.of(fold)), ...foldsOver(section, parts).map((fold) => foldEffect.of(fold)), ...headings]
  })
}

/** Shows these files in place of the ones that are there, with only the paths of those in `closed`. */
export function showFiles(state: EditorState, files: BufferFile[], closed: ReadonlySet<string> = new Set()): TransactionSpec {
  return redraw(state, files, follow(state.field(sectionsIn), files), { closed })
}

/** Opens or closes changes. A cursor in a removed line that goes away is then beside it. */
export function openChanges(state: EditorState, isOpen: (section: Section, change: FileChange) => boolean): TransactionSpec {
  const old = state.field(sectionsIn)
  return redraw(state, old.map(({ file }) => file), (pos) => placeAt(old, pos), { sections: withOpen(old, isOpen) })
}

/** Makes what was typed in the files' shared texts, as one step to undo, or part of the step that `command` began. */
export function save(state: EditorState, all: Typed[], undo: UndoAcross, command?: object) {
  const changed = all.flatMap(({ path, edits }) => {
    const section = sectionOf(state.field(sectionsIn), path)
    const text = section && liveTextOf(section.file)
    return text ? [{ text, edits }] : []
  })
  const make = () => {
    for (const { text, edits } of changed) {
      const whole = wholeEdits(text.toString(), edits)
      text.doc!.transact(() => {
        for (const { at, remove, insert } of whole) {
          // An excerpt that ends in what is replaced then ends after what is there instead.
          if (insert) text.insert(at, insert)
          if (remove > 0) text.delete(at + insert.length, remove)
        }
      })
    }
  }
  undo.edit(changed.map(({ text }) => text), make, command)
}

/** Compares the files again after typing; null if nothing was typed. */
export function settle(state: EditorState): TransactionSpec | null {
  const sections = state.field(sectionsIn)
  return sections.some((s) => s.isTyped) ? redraw(state, sections.map((s) => s.file), (pos) => placeAt(sections, pos)) : null
}

/** How places in a text move with edits that go from its end to its start. The start of a line that has text or a line below stays with it when others come above. */
const moverThrough = (text: string, edits: Edit[]) => (offset: number) =>
  edits.reduce((at, edit) => {
    const isAbove = at === edit.at && edit.remove === 0 && edit.insert.endsWith('\n') && at < text.length && (at === 0 || text[at - 1] === '\n')
    return isAbove ? at + edit.insert.length : moveThrough(at, edit)
  }, offset)

/** What a shared text says was done to it, as edits from its end to its start. */
export function editsOf(delta: Y.YTextEvent['delta']): Edit[] {
  const edits: Edit[] = []
  let at = 0
  for (const { retain = 0, insert, delete: remove = 0 } of delta) {
    at += retain
    const added = typeof insert === 'string' ? insert : ''
    const last = edits.at(-1)
    if (last && last.at + last.remove === at && !retain) Object.assign(last, { remove: last.remove + remove, insert: last.insert + added })
    else if (added || remove) edits.push({ at, remove, insert: added })
    at += remove
  }
  return edits.reverse()
}

/** Shows what someone else changed in a text, or what was undone in it. `edits` are what was done, if that is known. Null if that is there already. An undo puts the cursor at the start of what it changed with `isAtStart`, or else at the end. */
export function showChanged(state: EditorState, text: Y.Text, isUndo: boolean, isAtStart = false, edits: Edit[] = []): TransactionSpec | null {
  const sections = state.field(sectionsIn)
  const section = sections.find(({ file }) => liveTextOf(file) === text)
  const now = section && sourceOf(section.file)
  if (!section?.source || !now) return null
  // What is typed here is there already, and settles once the command that typed it is done.
  if (section.isTyped ? section.source.text === now.text : isSameSource(section.source, now)) return null
  const files = sections.map((s) => s.file)
  const { at, insert } = editBetween(section.source.text, now.text)
  const place = { path: section.file.path, offset: isAtStart ? at : at + insert.length }
  // Also when the same text is typed again, which can have other excerpts.
  const isMoved = isUndo && section.source.text !== now.text
  const isKnown = applyEdits(section.source.text, edits) === now.text
  const move = isMoved ? () => place : follow(sections, files, isKnown ? [[section.file.path, moverThrough(section.source.text, edits)]] : [])
  const from = isKnown && edits.length === 1 ? positionOf(sections, { path: section.file.path, offset: edits[0].at }) : null
  const edit = from === null || from + edits[0].remove > state.doc.length ? null : { from, to: from + edits[0].remove, insert: edits[0].insert }
  return { ...redraw(state, files, move, { selection: isMoved ? EditorSelection.single(0) : undefined, edit }), scrollIntoView: isMoved }
}

export const liveTexts = (state: EditorState) => state.field(sectionsIn).flatMap(({ file }) => liveTextOf(file) ?? [])
