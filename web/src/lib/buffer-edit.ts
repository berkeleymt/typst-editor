import { compareLines } from './compare-lines'
import { type BufferFile, type BufferLine, type Gap, linesOf, liveTextOf, quietRuns, type Source, sourceOf } from './diff-buffer'
import type { ChangedLines } from './diff-rows'
import { areSameParts } from './excerpts'

/** A file's lines in the buffer, from a position in it on. */
export type Section = {
  file: BufferFile
  lines: BufferLine[]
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
  const parts = old && (before.length > 1 || now.length > 1) ? compareLines(before, now, 200) : null
  if (!parts) return (offset) => moveThrough(offset, edit)

  const textOf = (lines: string[]) => lines.map((line) => `${line}\n`).join('')
  /** Stretches of `old` up to `end`, and how places in each move. */
  const stretches: { end: number; by: number; edit: Edit }[] = [{ end: from, by: 0, edit: { at: from, remove: 0, insert: '' } }]
  let [at, by] = [from, 0]
  const add = (was: string, is: string) => {
    const change = editBetween(was, is)
    stretches.push({ end: at + was.length, by, edit: { ...change, at: at + change.at } })
    at += was.length
    by += is.length - was.length
  }
  for (let i = 0; i < parts.length; i++) {
    const { added, removed, value } = parts[i]
    const text = textOf(value)
    if (removed) add(text, parts[i + 1]?.added ? textOf(parts[++i].value) : '')
    else if (added) add('', text)
    else add(text, text)
  }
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
export function sectionsOf(files: BufferFile[], old: Section[] = [], sourceNow = sourceOf, closed: ReadonlySet<string> = new Set()): Section[] {
  const known = new Map(old.map((section) => [section.file.path, section]))
  const sections: Section[] = []
  let from = 0
  for (const file of files) {
    const before = known.get(file.path)
    const isClosed = closed.has(file.path)
    const source = isClosed ? undefined : sourceNow(file)
    const isSame = before && !before.isTyped && !before.isClosed && !isClosed && isSameFile(before.file, file) && isSameSource(before.source, source) && isSameKind(before.file, file)
    const lines = isClosed ? [closedLine] : isSame ? before.lines : linesOf(file, source)
    const section = { file, lines, from, source, isClosed }
    sections.push(section)
    from = endOf(section) + 1
  }
  return sections
}

/** One character, which its row is drawn as, so that it moves and is selected as one. */
const closedLine: BufferLine = { kind: 'file', text: '▸', words: [] }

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
  if (last && section.source && !isAtEnd(section, last)) gaps.push({ index: excerpts.length, pos: endOf(section), isBelow: true })
  return gaps
}

/** Whether nothing of the file comes after a line of it. */
function isAtEnd(section: Section, { at, from, to }: Row) {
  const rest = section.source!.text.slice(at + to - from, at + to - from + 2)
  return rest === '' || (rest === '\n' && !hasAllLines(section))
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
export function editIn({ section, rows: all }: Excerpt, from: number, to: number, insert: string, isLast: boolean, isReplacing = false): Edit | null {
  if (section.source === undefined) return null
  const { text: source } = section.source
  const rows = rowsAround(all, from, to)
  const current = rows.filter(({ isCurrent }) => isCurrent)

  if (from === to) {
    const row = rows.find((r) => r.from <= from && from <= r.to)
    if (!row || insert === '') return null
    if (row.isCurrent) return closed(section, { at: row.at + from - row.from, remove: 0, insert }, isAtEnd(section, row))
    // A new line after a removed one goes above the line that comes next.
    if (from !== row.to || !insert.startsWith('\n')) return null
    const next = current.find((r) => r.from > from)
    if (next) return { at: next.at, remove: 0, insert: `${insert.slice(1)}\n`, lead: -1 }
    const last = current.at(-1)
    return last ? closed(section, { at: last.at + last.to - last.from, remove: 0, insert }, isAtEnd(section, last)) : null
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
  if (from <= first.from && (to > last.to || (to === last.to && isLast && from < first.from && last === all.at(-1)))) {
    // Whole lines, with the line break after them.
    if (end < source.length) end++
    else if (begin > 0) begin--
    if (text && !text.endsWith('\n') && !isAtEnd(section, last)) text += '\n'
    else if (text && isAtEnd(section, last)) {
      const hasBreak = end > last.at + last.to - last.from
      // The line break above goes only if nothing is there instead.
      // Past the last line, the line break only keeps the next file apart.
      if (hasBreak || to > last.to) text = text.replace(/\n$/, '')
      const isClosed = text.endsWith('\n')
      if (hasBreak) text += '\n'
      else begin = first.at
      if (isClosed && to === last.to) return { at: begin, remove: end - begin, insert: text }
    }
  }
  // All of the file, with its last line break, which isn't shown.
  if (!isReplacing && !hasAllLines(section) && from === first.from && first === all[0] && first.at === 0 && to === last.to && last === all.at(-1) && isAtEnd(section, last) && /[^\n]\n$/.test(insert)) {
    return { at: 0, remove: source.length, insert }
  }
  if (begin === end && !(from >= first.from && from <= first.to)) return null
  const edit = { at: begin, remove: end - begin, insert: text }
  return isReplacing ? edit : closed(section, edit, isAtEnd(section, last))
}

/** Whether an empty last line is shown too, which it isn't among changes. */
const hasAllLines = ({ file }: Section) => file.kind === 'same'

/** Where the last line break of a file isn't shown as a line, an empty last line needs one more. */
function closed(section: Section, edit: Edit, isAtEnd: boolean): Edit {
  const source = section.source?.text ?? ''
  if (!isAtEnd || source.endsWith('\n') || hasAllLines(section)) return edit
  const next = applyEdit(source, edit)
  return next.endsWith('\n') && edit.at + edit.remove === source.length ? { ...edit, insert: `${edit.insert}\n` } : edit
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

const together = (a: Gap | undefined, b: Gap | undefined) => (a && b ? { length: a.length + b.length, lines: a.lines + b.lines, before: a.before + b.before } : (a ?? b))

export type Fold = { from: number; to: number }

/** Whole texts have nothing to fold, and excerpts already leave out what isn't asked for. */
const canFold = ({ file, source }: Section) => file.kind !== 'same' && source?.parts === 'all'

function runsOf(section: Section): Fold[] {
  if (!canFold(section)) return []
  const rows = rowsOf(section)
  return quietRuns(section.lines).map(({ first, last }) => ({ from: rows[first].from, to: rows[last].to }))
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
  return quietRuns(section.lines).flatMap((run) => {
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
  return row ? row.from + offset - row.at : section.from
}

/** A run of changed lines: where it is in the buffer, and which lines of its file it is. */
export type ShownChange = { path: string; from: number; to: number; lines: ChangedLines }

function changesOf(section: Section): ShownChange[] {
  const changes: ShownChange[] = []
  let [now, old] = [0, 0]
  let open: ShownChange | null = null
  for (const { index, from, to } of rowsOf(section)) {
    const { kind, gap } = section.lines[index]
    if (kind === 'same' || gap) open = null
    now += gap?.lines ?? 0
    old += gap?.before ?? 0
    if (kind !== 'same' && !open) changes.push((open = { path: section.file.path, from, to, lines: { from: now, to: now, old_from: old, old_to: old } }))
    if (kind !== 'removed') now++
    if (kind !== 'added') old++
    if (open) Object.assign(open, { to, lines: { ...open.lines, to: now, old_to: old } })
  }
  return changes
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

/** Where each run of changed lines starts. A closed file that changed is one, and so is a note about one. */
export const changeStarts = (sections: Section[]) =>
  sections.flatMap(({ file, lines, from, isClosed }) => {
    if (isClosed || file.kind === 'note') return hasChanged(file) ? [from] : []
    const isChanged = (line?: BufferLine) => line?.kind === 'added' || line?.kind === 'removed'
    const starts: number[] = []
    let pos = from
    lines.forEach((line, i) => {
      if (isChanged(line) && (line.gap || !isChanged(lines[i - 1]))) starts.push(pos)
      pos += line.text.length + 1
    })
    return starts
  })
