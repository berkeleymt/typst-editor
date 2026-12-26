import { compareParts } from './compare'
import { type BufferFile, type BufferLine, type Change, type Gap, linesOf, liveTextOf, quietRuns, type Source, sourceOf } from './diff-buffer'
import type { ChangedLines } from './diff-rows'
import { areSameParts } from './excerpts'

/** A file's lines in the buffer, from a position in it on. */
export type Section = {
  file: BufferFile
  lines: BufferLine[]
  /** What changed in it, whether that is open or not, when its text was `compared`. */
  changes: Change[]
  compared: string
  from: number
  /** Only its row is shown, as the one character of a line. */
  isClosed?: boolean
  /** The file's text now, which the lines that aren't removed show; not there when a note is shown instead. */
  source?: Source
  /** Something was typed in it, and its lines aren't compared again yet. */
  isTyped?: boolean
}

/** One stretch of a text replaced. */
export type Edit = {
  at: number
  remove: number
  insert: string
  /** How much later in `insert` the text comes that was asked for; negative if its start was left out. */
  lead?: number
}

/** The edit without what the one before it in the same text already replaced; null if nothing is left of it. */
export function afterEdit(edit: Edit, before: Edit | undefined): Edit | null {
  const from = before ? Math.max(edit.at, before.at + before.remove) : edit.at
  if (from === edit.at) return edit
  const remove = Math.max(edit.at + edit.remove - from, 0)
  return remove > 0 || edit.insert ? { ...edit, at: from, remove } : null
}

export const applyEdit = (text: string, { at, remove, insert }: Edit) => text.slice(0, at) + insert + text.slice(at + remove)

/** Makes edits that go from the end of the text to its start and don't overlap, in time that doesn't grow with each of them. */
export function applyEdits(text: string, edits: Edit[]): string {
  const pieces: string[] = []
  let end = text.length
  for (const { at, remove, insert } of edits) {
    pieces.push(text.slice(at + remove, end), insert)
    end = at
  }
  return [...pieces, text.slice(0, end)].reverse().join('')
}

/** Whether this is between the two halves of a character. */
const isInside = (text: string, at: number) => /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(Math.max(at - 1, 0), at + 1))

/** The same edits for a shared text, which can't cut a character in half. Two that touch inside one become one; others stay apart, for what someone else types between them. */
export function wholeEdits(text: string, edits: Edit[]): Edit[] {
  const apart: Edit[] = []
  for (const { at, remove, insert } of edits) {
    const last = apart.at(-1)
    if (last && at + remove === last.at && isInside(text, last.at)) apart[apart.length - 1] = { at, remove: remove + last.remove, insert: insert + last.insert }
    else apart.push({ at, remove, insert })
  }
  return apart.map((edit) => wholeCharacters(text, edit))
}

/** The same edit without cutting a character in half, which a shared text can't do: 😀 and 😁 have their first half in common. */
export function wholeCharacters(text: string, edit: Edit): Edit {
  let { at, remove, insert } = edit
  if (isInside(text, at + remove)) {
    insert += text[at + remove]
    remove++
  }
  if (isInside(text, at)) {
    at--
    insert = text[at] + insert
    remove++
  }
  return { ...edit, at, remove, insert }
}

/** What was replaced to get from one text to the other. */
export function editBetween(old: string, next: string): Edit {
  const most = Math.min(old.length, next.length)
  let start = 0
  while (start < most && old[start] === next[start]) start++
  let end = 0
  while (end < most - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++
  return { at: start, remove: old.length - start - end, insert: next.slice(start, next.length - end) }
}

/** Where a place in a text is after an edit. */
export function moveThrough(offset: number, { at, remove, insert }: Edit) {
  if (offset <= at) return offset
  return offset >= at + remove ? offset - remove + insert.length : at
}

/** Where places in `old` are in `next`, which can differ from it in several places. A place in an unchanged line stays in that line. */
export function moverBetween(old: string, next: string): (offset: number) => number {
  const edit = editBetween(old, next)
  const from = edit.at === 0 ? 0 : old.lastIndexOf('\n', edit.at - 1) + 1
  const lineEnd = old.indexOf('\n', edit.at + edit.remove)
  const after = lineEnd < 0 ? 0 : old.length - lineEnd
  const [before, now] = [old, next].map((text) => text.slice(from, text.length - after).split('\n'))
  if (!old || (before.length === 1 && now.length === 1)) return (offset) => moveThrough(offset, edit)

  const textOf = (lines: string[]) => lines.map((line) => `${line}\n`).join('')
  /** Stretches of `old` up to `end`, and how places in each move. */
  const stretches: { end: number; by: number; edit: Edit }[] = [{ end: from, by: 0, edit: { at: from, remove: 0, insert: '' } }]
  let [at, by, done] = [from, 0, 0]
  const add = (was: string, is: string) => {
    const change = editBetween(was, is)
    stretches.push({ end: at + was.length, by, edit: { ...change, at: at + change.at } })
    at += was.length
    by += is.length - was.length
  }
  const keep = (until: number) => {
    const same = textOf(before.slice(done, until))
    add(same, same)
  }
  for (const { fromA, toA, fromB, toB } of compareParts(before, now)) {
    keep(fromA)
    add(textOf(before.slice(fromA, toA)), textOf(now.slice(fromB, toB)))
    done = toA
  }
  keep(before.length)
  return (offset) => {
    const stretch = stretches.find(({ end }) => offset < end)
    return Math.min(stretch ? moveThrough(offset, stretch.edit) + stretch.by : offset + by, next.length)
  }
}

/** A file that is made where another was isn't the same one. */
export function isSameFile(a: BufferFile, b: BufferFile) {
  const documentOf = (file: BufferFile) => ('now' in file && 'document' in file.now.id ? file.now.id.document : null)
  const [one, other] = [documentOf(a), documentOf(b)]
  return a.path === b.path && (!one || !other || one === other)
}

/** The files one after another, with what `sourceNow` says each has. Those that are the same in `old` keep the lines they have there, as comparing takes a while. */
export function sectionsOf(files: BufferFile[], old: Section[] = [], sourceNow = sourceOf, closed: ReadonlySet<string> = new Set(), isOpenAtFirst = true): Section[] {
  const known = new Map(old.map((section) => [section.file.path, section]))
  const sections: Section[] = []
  let from = 0
  for (const file of files) {
    const before = known.get(file.path)
    const isClosed = closed.has(file.path)
    const source = isClosed ? undefined : sourceNow(file)
    const isSame = before && !before.isTyped && !before.isClosed && !isClosed && isSameFile(before.file, file) && isSameSource(before.source, source) && isSameKind(before.file, file)
    const { lines, changes } = isClosed ? { lines: [closedLine], changes: [] } : isSame ? before : linesOf(file, source, openAsBefore(before, file, source, isOpenAtFirst))
    const section = { file, lines, changes, compared: source?.text ?? '', from, source, isClosed }
    sections.push(section)
    from = endOf(section) + 1
  }
  return sections
}

/** A change stays open or closed as people type in it. Two that become one are open if either was, and a new one is as they are at first. */
function openAsBefore(before: Section | undefined, file: BufferFile, source: Source | undefined, isOpenAtFirst: boolean) {
  if (!before || !source || !isSameFile(before.file, file) || before.changes.every(({ isOpen }) => isOpen === isOpenAtFirst)) return () => isOpenAtFirst
  const oldTextIn = (file: BufferFile) => ('before' in file ? file.before.text : '')
  const isSameOld = oldTextIn(before.file) === oldTextIn(file)
  const move = moverBetween(before.compared, source.text)
  const starts = startsOf(before.compared)
  const lineAt = lineFinder(source.text)
  const was = before.changes.map(({ lines, isOpen }) => {
    const start = starts[lines.from]
    // Below the last line, which has no line break.
    const from = start === undefined ? lineAt(source.text.length) + 1 : lineAt(move(start))
    return { ...lines, isOpen, from, to: lines.to > lines.from ? lineAt(move((starts[lines.to] ?? before.compared.length + 1) - 1)) + 1 : from }
  })
  return (now: ChangedLines) => {
    const same = was.filter((old) => (now.from < old.to && old.from < now.to) || (now.from === old.from && (now.from === now.to || old.from === old.to)) || (isSameOld && now.old_from < old.old_to && old.old_from < now.old_to))
    return same.length > 0 ? same.some(({ isOpen }) => isOpen) : isOpenAtFirst
  }
}

/** Where each line of a text starts. */
function startsOf(text: string): number[] {
  const starts = [0]
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  return starts
}

/** Finds the line of a place in a text, counted from 0. */
function lineFinder(text: string) {
  const starts = startsOf(text)
  return (offset: number) => {
    let [low, high] = [0, starts.length]
    while (high - low > 1) {
      const middle = (low + high) >> 1
      if (starts[middle] <= offset) low = middle
      else high = middle
    }
    return low
  }
}

/** The sections with these changes open, and the others as they are. */
export function withOpen(sections: Section[], isOpen: (section: Section, change: Change) => boolean): Section[] {
  let from = 0
  return sections.map((section) => {
    const open = new Set(section.changes.filter((change) => isOpen(section, change)).map(({ lines }) => lines.old_from + ':' + lines.from))
    const isSame = section.changes.every((change) => change.isOpen === open.has(change.lines.old_from + ':' + change.lines.from))
    const next = isSame ? { ...section, from } : { ...section, from, ...linesOf(section.file, section.source, ({ old_from, from }) => open.has(old_from + ':' + from)) }
    from = endOf(next) + 1
    return next
  })
}

/** An empty line, so that no command finds text in it to change or copy. */
const closedLine: BufferLine = { kind: 'file', text: '', words: [] }

/** The paths of the files that are closed. */
export const closedIn = (sections: Section[]): ReadonlySet<string> => new Set(sections.filter(({ isClosed }) => isClosed).map(({ file }) => file.path))

export const isSameSource = (a: Source | undefined, b: Source | undefined) => a?.text === b?.text && areSameParts(a?.parts ?? 'all', b?.parts ?? 'all')

/** Whether the same source has the same lines in both. */
function isSameKind(a: BufferFile, b: BufferFile) {
  if (a.kind !== b.kind || !liveTextOf(a) !== !liveTextOf(b)) return false
  if (a.kind === 'note' && b.kind === 'note') return a.note === b.note
  return !('before' in a && 'before' in b) || a.before.text === b.before.text
}

export const endOf = ({ lines, from }: Section) => from + lines.reduce((sum, { text }) => sum + text.length + 1, 0) - 1

export const textOf = (sections: Section[]) => sections.flatMap(({ lines }) => lines.map(({ text }) => text)).join('\n')

/** The files with any of a stretch of the buffer. */
export function sectionsBetween(sections: Section[], from: number, to: number): Section[] {
  const first = Math.max(sections.findLastIndex((section) => section.from <= from), 0)
  const after = sections.findIndex((section) => section.from > to)
  return sections.slice(first, after < 0 ? undefined : after)
}

type Row = { index: number; from: number; to: number; isCurrent: boolean; /** Where a current line is in the source. */ at: number }
const found = new WeakMap<Section, Row[]>()

function rowsOf(section: Section): Row[] {
  let rows = found.get(section)
  if (rows) return rows
  let from = section.from
  let at = 0
  rows = section.lines.map(({ kind, text, gap }, index) => {
    at += gap?.length ?? 0
    const isCurrent = kind === 'same' || kind === 'added'
    const row = { index, from, to: from + text.length, isCurrent, at }
    from = row.to + 1
    if (isCurrent) at += text.length + 1
    return row
  })
  found.set(section, rows)
  return rows
}
const foundCurrent = new WeakMap<Section, Row[]>()
function currentRows(section: Section): Row[] {
  let rows = foundCurrent.get(section)
  if (!rows) foundCurrent.set(section, (rows = rowsOf(section).filter((row) => row.isCurrent)))
  return rows
}

/** Lines of one file with nothing left out between them. */
type Excerpt = { section: Section; rows: Row[]; from: number; to: number }
const foundExcerpts = new WeakMap<Section, Excerpt[]>()
function excerptsOf(section: Section): Excerpt[] {
  let excerpts = foundExcerpts.get(section)
  if (excerpts) return excerpts
  const rows = rowsOf(section)
  const starts = rows.filter(({ index }) => index === 0 || section.lines[index].gap).map(({ index }) => index)
  excerpts = starts.map((start, i) => {
    const own = rows.slice(start, starts[i + 1])
    return { section, rows: own, from: own[0].from, to: own.at(-1)!.to }
  })
  foundExcerpts.set(section, excerpts)
  return excerpts
}

/** The excerpts with any of a stretch of the buffer. One that starts where a selection ends has none of it. */
export const excerptsIn = (sections: Section[], from: number, to: number): Excerpt[] =>
  sectionsBetween(sections, from, to)
    .flatMap(excerptsOf)
    .filter((excerpt) => excerpt.to >= from && (excerpt.from < to || excerpt.from === from || (excerpt.from === to && isLastEmpty(sections, excerpt))))

/** At the end of the buffer, all that there is to select of an empty file. */
const isLastEmpty = (sections: Section[], { section, from, to }: Excerpt) => from === to && section === sections.at(-1) && to === endOf(section)

/** Whether an excerpt starts here. */
export const isEdge = (sections: Section[], pos: number) => excerptsIn(sections, pos, pos).some(({ from }) => from === pos)

/** Where in the buffer lines of a file are left out: above the first line, between two excerpts, or below the last line. */
export function gapsOf(section: Section): { index: number; pos: number; isBelow: boolean }[] {
  const excerpts = excerptsOf(section)
  const gaps = excerpts.flatMap(({ from, rows }, index) => (section.lines[rows[0].index].gap ? { index, pos: from, isBelow: false } : []))
  const last = currentRows(section).at(-1)
  if (last && section.source && last.at + last.to - last.from + 1 < section.source.text.length) gaps.push({ index: excerpts.length, pos: endOf(section), isBelow: true })
  return gaps
}

export type Place = { path: string; offset: number }

/** The lines of a section that show the file's text or its old one, with where each is in that text. */
export function shownLines(section: Section, side: 'now' | 'before'): { from: number; at: number; length: number }[] {
  return side === 'before' ? removedRows(section) : currentRows(section).map(({ from, to, at }) => ({ from, at, length: to - from }))
}

/** The place in a file that a position in the buffer shows; null in a removed line or a note. */
export function placeAt(sections: Section[], pos: number): Place | null {
  const section = sections.findLast(({ from }) => from <= pos)
  const row = section && currentRows(section).find(({ from, to }) => from <= pos && pos <= to)
  return row ? { path: section.file.path, offset: row.at + pos - row.from } : null
}

/** Where the line of the buffer with this number starts in its file, counting from 1. Null for a removed line. */
export function placeOfLine(sections: Section[], number: number): Place | null {
  let index = number - 1
  for (const section of sections) {
    const row = rowsOf(section)[index]
    if (row) return row.isCurrent ? { path: section.file.path, offset: row.at } : null
    index -= section.lines.length
  }
  return null
}

/** The place at a position, or the closest one after the removed lines it is in. */
export function closestPlace(sections: Section[], pos: number): Place | null {
  const section = sections.findLast(({ from }) => from <= pos)
  const place = placeAt(sections, pos)
  if (place || !section) return place
  const rows = currentRows(section)
  const [next, last] = [rows.find(({ from }) => from > pos), rows.at(-1)]
  const offset = next ? next.at : last && last.at + last.to - last.from
  return offset === undefined ? null : { path: section.file.path, offset }
}

/** The text of a file with the old lines back in place of a change. At the end, the last line break or the lack of one comes back too. */
export function withoutChange({ file, source, changes }: Section, { lines: { from, to }, removed }: Change): string {
  const before = 'before' in file ? file.before.text : ''
  if (changes.length === 1) return before
  const now = source?.text ?? ''
  const lines = now.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const isBroken = (to >= lines.length ? before : now).endsWith('\n')
  lines.splice(from, to - from, ...removed.map(({ text }) => text))
  return lines.join('\n') + (isBroken ? '\n' : '')
}

export function positionOf(sections: Section[], { path, offset }: Place): number | null {
  const section = sections.find(({ file }) => file.path === path)
  const row = section && currentRows(section).findLast(({ at }) => at <= offset)
  return row ? Math.min(row.from + offset - row.at, row.to) : null
}

/** The stretches of the buffer that show a stretch of a file: none if it is left out, and several with removed lines or a gap in the middle. */
export function rangesOf(sections: Section[], path: string, from: number, to: number): { from: number; to: number }[] {
  const section = sections.find(({ file }) => file.path === path)
  const ranges: { from: number; to: number }[] = []
  let last: Row | undefined
  for (const row of section ? currentRows(section) : []) {
    if (row.at > to || row.at + row.to - row.from < from) continue
    const range = { from: row.from + Math.max(from - row.at, 0), to: Math.min(row.from + to - row.at, row.to) }
    const isNext = last && last.index + 1 === row.index && !section!.lines[row.index].gap
    if (isNext) ranges.at(-1)!.to = range.to
    else ranges.push(range)
    last = row
  }
  return ranges
}

/** The one stretch of the buffer that shows all of a stretch of a file, up to the first removed line in it. Null if any of it is left out. */
export function rangeOf(sections: Section[], path: string, from: number, to: number): { from: number; to: number } | null {
  const ranges = rangesOf(sections, path, from, to)
  const [first, last] = [ranges[0], ranges.at(-1)]
  if (!first || !last || placeAt(sections, first.from)?.offset !== from || placeAt(sections, last.to)?.offset !== to) return null
  return ranges.length === 1 || excerptsIn(sections, first.from, last.to).length === 1 ? first : null
}

/** The rows at a stretch, and those on both sides of it up to one of the file's text: thousands of edits at once can't each go through all rows. */
function rowsAround(rows: Row[], from: number, to: number): Row[] {
  let [start, end] = [0, rows.length]
  while (start < end) {
    const middle = (start + end) >> 1
    if (rows[middle].to < from) start = middle + 1
    else end = middle
  }
  while (end < rows.length && rows[end].from <= to) end++
  do start--
  while (start > 0 && !rows[start].isCurrent)
  while (end < rows.length && !rows[end].isCurrent) end++
  return rows.slice(Math.max(start, 0), end + 1)
}

/**
 * What replacing a stretch of the buffer means for the text of a file, in one
 * excerpt of it: removed lines in the stretch aren't part of it. Null if
 * nothing in the stretch can change.
 */
export function editIn({ section, rows: all }: Excerpt, from: number, to: number, insert: string, isLast: boolean): Edit | null {
  if (section.source === undefined) return null
  const { text: source } = section.source
  const rows = rowsAround(all, from, to)
  const current = rows.filter(({ isCurrent }) => isCurrent)

  if (from === to) {
    const row = rows.find((r) => r.from <= from && from <= r.to)
    if (!row || insert === '') return null
    if (row.isCurrent) return { at: row.at + from - row.from, remove: 0, insert }
    // A new line after a removed one goes above the line that comes next.
    if (from !== row.to || !insert.startsWith('\n')) return null
    const next = current.find((r) => r.from > from)
    if (next) return { at: next.at, remove: 0, insert: `${insert.slice(1)}\n`, lead: -1 }
    const last = current.at(-1)
    return last ? { at: last.at + last.to - last.from, remove: 0, insert } : null
  }

  const start = rows.find((r) => r.to === from)
  const after = start && rows[rows.indexOf(start) + 1]
  if (start && after && to === after.from && (!start.isCurrent || !after.isCurrent)) {
    // Only the line break beside a removed line: join the current lines on both sides of it.
    if (!start.isCurrent && !after.isCurrent) return null
    const above = current.findLast((r) => r.to <= from)
    const below = current.find((r) => r.from >= to)
    return above && below ? { at: below.at - 1, remove: 1, insert } : null
  }

  const touched = current.filter((r) => r.from <= to && r.to >= from)
  if (touched.length === 0) return null
  const [first, last] = [touched[0], touched.at(-1)!]
  let begin = first.at + Math.max(from - first.from, 0)
  let end = last.at + Math.min(to, last.to) - last.from
  let text = insert
  // Up to somewhere in a removed line, there is still a line after what was replaced.
  const isLineLeft = rows.some((r) => !r.isCurrent && r.from < to && to <= r.to)
  // The line break before what was replaced is beside a removed line, so another line break has to go with it.
  const isBreakTaken = !insert && start !== undefined && !start.isCurrent && to === last.to
  if (from <= first.from && !isLineLeft && (to > last.to || isBreakTaken || (to === last.to && isLast && from < first.from && last === all.at(-1)))) {
    // Whole lines, with the line break after them, or the one before the last line of the file.
    if (end < source.length) {
      end++
      if (text && !text.endsWith('\n')) text += '\n'
    } else if (!text && begin > 0 && (begin === end || !source.endsWith('\n'))) begin--
    // Past the last line, the line break only keeps the next file apart.
    else if (to > last.to) text = text.replace(/\n$/, '')
  }
  if (begin === end && !(from >= first.from && from <= first.to)) return null
  return { at: begin, remove: end - begin, insert: text }
}

/**
 * The sections if the buffer itself changes as asked: an edit within the
 * current lines of one file, or of whole ones. Its lines aren't compared
 * again yet. Null if removed lines are in the way.
 */
export function editInPlace(sections: Section[], from: number, to: number, insert: string, source: Source): Section[] | null {
  const index = sections.findLastIndex((s) => s.from <= from)
  const section = sections[index]
  const rows = rowsOf(section)
  const first = rows.findIndex((r) => r.from <= from && from <= r.to)
  let last = rows.findIndex((r) => r.from <= to && to <= r.to)
  let lines: string[]
  const isWhole = from === rows[first]?.from && to > from && (last < 0 ? to === endOf(section) + 1 : rows[last].from === to) && (insert === '' || insert.endsWith('\n'))
  if (first < 0) return null
  if (isWhole) {
    last = (last < 0 ? rows.length : last) - 1
    lines = insert === '' ? [] : insert.slice(0, -1).split('\n')
    if (lines.length + rows.length - (last - first + 1) === 0) return null
  } else {
    if (last < 0) return null
    lines = (section.lines[first].text.slice(0, from - rows[first].from) + insert + section.lines[last].text.slice(to - rows[last].from)).split('\n')
  }
  if (!rows.slice(first, last + 1).every((r) => r.isCurrent)) return null
  const isSame = first === last && lines.length === 1 && lines[0] === section.lines[first].text
  const edited = lines.map((text): BufferLine => ({ kind: isSame ? section.lines[first].kind : 'added', text, words: [] }))
  const [below, ...rest] = [...edited, ...section.lines.slice(last + 1)]
  // What is left out above lines that are gone is now above the next ones.
  const { gap } = section.lines[first]
  const next = { ...section, source, isTyped: true, lines: [...section.lines.slice(0, first), ...(below ? [{ ...below, gap: together(gap, below.gap) }] : []), ...rest] }
  const by = insert.length - (to - from)
  return sections.map((s, i) => (i < index ? s : i === index ? next : { ...s, from: s.from + by }))
}

const together = (a: Gap | undefined, b: Gap | undefined) => (a && b ? { length: a.length + b.length, lines: a.lines + b.lines } : (a ?? b))

export type Fold = { from: number; to: number }

/** Whole texts have nothing to fold, and excerpts already leave out what isn't asked for. */
const canFold = ({ file, source }: Section) => file.kind !== 'same' && source?.parts === 'all'

function runsOf(section: Section): Fold[] {
  if (!canFold(section)) return []
  const rows = rowsOf(section)
  return quietRuns(section.lines, section.changes).map(({ first, last }) => ({ from: rows[first].from, to: rows[last].to }))
}

/** What to fold: in a file that just came, every unchanged run; in others only what was folded. */
export function foldsAfter(old: Section[], next: Section[], folds: Fold[]): Fold[] {
  return next.flatMap((section) => {
    const before = old.find((s) => isSameFile(s.file, section.file))
    if (before?.source === undefined || section.source === undefined) return runsOf(section)
    const move = moverBetween(before.source.text, section.source.text)
    const was = folds.flatMap((fold) => {
      const rows = currentRows(before).filter((r) => r.from >= fold.from && r.to <= fold.to)
      if (rows.length === 0) return []
      const last = rows.at(-1)!
      return { from: move(rows[0].at), to: move(last.at + last.to - last.from) }
    })
    return foldsOver(section, was)
  })
}

/** The unchanged runs of a file, as far as they are in `parts` of its text. */
export function foldsOver(section: Section, parts: Fold[]): Fold[] {
  if (parts.length === 0 || !canFold(section)) return []
  const rows = rowsOf(section)
  return quietRuns(section.lines, section.changes).flatMap((run) => {
    const lines = rows.slice(run.first, run.last + 1)
    return parts.flatMap(({ from, to }) => {
      const inside = lines.filter((r) => r.at >= from && r.at + r.to - r.from <= to)
      return inside.length > 3 ? { from: inside[0].from, to: inside.at(-1)!.to } : []
    })
  })
}

type RemovedRow = { from: number; at: number; length: number }
const removed = new WeakMap<Section, RemovedRow[]>()

/** A file's removed lines, with where each is in its old text. */
function removedRows(section: Section): RemovedRow[] {
  const known = removed.get(section)
  if (known) return known
  const { file, lines } = section
  if (!('before' in file)) return []
  const starts = [0]
  for (const text of file.before.text.split('\n')) starts.push(starts.at(-1)! + text.length + 1)
  const rows = rowsOf(section).flatMap(({ index, from }) => {
    const { kind, number, text } = lines[index]
    return kind === 'removed' ? { from, at: starts[number! - 1], length: text.length } : []
  })
  removed.set(section, rows)
  return rows
}

/** Where in a file's old text a position in one of its removed lines is; null in other lines. */
export function removedAt(section: Section, pos: number): number | null {
  const row = removedRows(section).find(({ from, length }) => from <= pos && pos <= from + length)
  return row ? row.at + pos - row.from : null
}

/** The position that shows a place in a file's old text, or the file's start if that line isn't removed now. */
export function removedPosition(section: Section, offset: number): number {
  const row = removedRows(section).find(({ at, length }) => at <= offset && offset <= at + length)
  if (row) return row.from + offset - row.at
  const before = 'before' in section.file ? section.file.before.text : ''
  const line = lineFinder(before)(offset)
  return changesOf(section).find(({ lines }) => lines.old_from <= line && line < lines.old_to)?.from ?? section.from
}

/** A change where it is in the buffer: its lines, or the line that its removed ones are above while it is closed. `isBelow` if they are below that instead, at the end of the file. */
export type ShownChange = { path: string; change: Change; lines: ChangedLines; from: number; to: number; isBelow: boolean }

/** Those of an open file that have a line shown, or one beside them. */
export function changesOf(section: Section): ShownChange[] {
  const rows = new Map<Change, { from: number; to: number }>()
  const byLine = new Map<number, Row>()
  for (const row of rowsOf(section)) {
    const { change, number } = section.lines[row.index]
    if (row.isCurrent) byLine.set(number! - 1, row)
    if (!change) continue
    const known = rows.get(change)
    if (known) known.to = row.to
    else rows.set(change, { from: row.from, to: row.to })
  }
  return section.changes.flatMap((change) => {
    const { lines } = change
    const beside = byLine.get(lines.from) ?? byLine.get(lines.from - 1)
    const place = rows.get(change) ?? (beside && { from: beside.from, to: beside.to })
    return place ? [{ path: section.file.path, change, lines, ...place, isBelow: !rows.has(change) && !byLine.has(lines.from) }] : []
  })
}

/** The changes with any line in a part of the buffer. */
export const changesIn = (sections: Section[], from: number, to: number) =>
  sectionsBetween(sections, from, to).filter(({ file, isClosed }) => 'now' in file && !isClosed).flatMap((section) => changesOf(section).filter((change) => change.from <= to && change.to >= from))

/** Whether a file that shows no lines of its own changed. */
function hasChanged(file: BufferFile) {
  // Search results have notes too, which say nothing of the file.
  if (file.kind === 'note') return !!(file.id || file.status || file.counts || file.from)
  // The changes keep a file that was changed back until the next commit.
  if (file.kind === 'changed') return !!file.from || file.before.text !== file.now.text.toString()
  return file.kind !== 'same'
}

/** Where each change starts. A closed file that changed is one, and so is a note about one. */
export const changeStarts = (sections: Section[]) =>
  sections.flatMap((section) => (section.isClosed || section.file.kind === 'note' ? (hasChanged(section.file) ? [section.from] : []) : changesOf(section).map(({ from }) => from)))
