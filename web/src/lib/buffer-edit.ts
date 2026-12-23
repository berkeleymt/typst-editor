import { compareLines } from './compare-lines'
import { type BufferFile, type BufferLine, linesOf, liveTextOf, quietRuns, sourceOf } from './diff-buffer'
import type { ChangedLines } from './diff-rows'

/** A file's lines in the buffer, from a position in it on. */
export type Section = {
  file: BufferFile
  lines: BufferLine[]
  from: number
  /** The file's text now, which the lines that aren't removed show; not there when a note is shown instead. */
  source?: string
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

/** The files one after another, with the text that `textOf` says each has. Those that are the same in `old` keep the lines they have there, as comparing takes a while. */
export function sectionsOf(files: BufferFile[], old: Section[] = [], textOf = sourceOf): Section[] {
  const known = new Map(old.map((section) => [section.file.path, section]))
  const sections: Section[] = []
  let from = 0
  for (const file of files) {
    const before = known.get(file.path)
    const source = textOf(file)
    const isSame = before && !before.isTyped && before.source === source && isSameKind(before.file, file)
    const section = { file, lines: isSame ? before.lines : linesOf(file, source), from, source }
    sections.push(section)
    from = endOf(section) + 1
  }
  return sections
}

/** Whether the same source has the same lines in both. */
function isSameKind(a: BufferFile, b: BufferFile) {
  if (a.kind !== b.kind || !liveTextOf(a) !== !liveTextOf(b)) return false
  if (a.kind === 'note' && b.kind === 'note') return a.note === b.note
  return !('before' in a && 'before' in b) || a.before.text === b.before.text
}

export const endOf = ({ lines, from }: Section) => from + lines.reduce((sum, { text }) => sum + text.length + 1, 0) - 1

export const textOf = (sections: Section[]) => sections.flatMap(({ lines }) => lines.map(({ text }) => text)).join('\n')

type Row = { index: number; from: number; to: number; isCurrent: boolean; /** Where a current line is in the source. */ at: number }
const found = new WeakMap<Section, Row[]>()

function rowsOf(section: Section): Row[] {
  let rows = found.get(section)
  if (rows) return rows
  let from = section.from
  let at = 0
  rows = section.lines.map(({ kind, text }, index) => {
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

export type Place = { path: string; offset: number }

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

/**
 * What replacing a stretch of the buffer means for the text of one of its
 * files: removed lines in the stretch aren't part of it. Null if nothing in
 * the stretch can change.
 */
export function editIn(section: Section, from: number, to: number, insert: string, isLast: boolean, isReplacing = false): Edit | null {
  const { source } = section
  if (source === undefined) return null
  const rows = rowsOf(section)
  const current = currentRows(section)
  const isAtEnd = (row: Row) => row === current.at(-1)

  if (from === to) {
    const row = rows.find((r) => r.from <= from && from <= r.to)
    if (!row || insert === '') return null
    if (row.isCurrent) return closed(section, { at: row.at + from - row.from, remove: 0, insert }, isAtEnd(row))
    // A new line after a removed one goes above the line that comes next.
    if (from !== row.to || !insert.startsWith('\n')) return null
    const next = current.find((r) => r.from > from)
    if (next) return { at: next.at, remove: 0, insert: `${insert.slice(1)}\n`, lead: -1 }
    const last = current.at(-1)
    return last ? closed(section, { at: last.at + last.to - last.from, remove: 0, insert }, true) : null
  }

  const start = rows.find((r) => r.to === from)
  const after = start && rows[start.index + 1]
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
  let lead = 0
  if (from <= first.from && (to > last.to || (to === last.to && isLast && from < first.from && last.index === rows.length - 1))) {
    // Whole lines, with the line break after them.
    if (end < source.length) end++
    else if (begin > 0) begin--
    if (text && !text.endsWith('\n') && !isAtEnd(last)) text += '\n'
    else if (text && isAtEnd(last)) {
      const hasBreak = end > last.at + last.to - last.from
      // Past the last line, the line break only keeps the next file apart.
      if (hasBreak || to > last.to) text = text.replace(/\n$/, '')
      const isClosed = text.endsWith('\n')
      if (hasBreak) text += '\n'
      else if (begin < first.at) {
        text = `\n${text}`
        lead = 1
      }
      if (isClosed && to === last.to) return { at: begin, remove: end - begin, insert: text, lead }
    }
  }
  // All of the file, with its last line break, which isn't shown.
  if (!isReplacing && !hasAllLines(section) && from === first.from && first.index === 0 && to === last.to && last.index === rows.length - 1 && /[^\n]\n$/.test(insert)) {
    return { at: 0, remove: source.length, insert }
  }
  if (begin === end && !(from >= first.from && from <= first.to)) return null
  const edit = { at: begin, remove: end - begin, insert: text, lead }
  return isReplacing ? edit : closed(section, edit, isAtEnd(last))
}

/** Whether an empty last line is shown too, which it isn't among changes. */
const hasAllLines = ({ file }: Section) => file.kind === 'same'

/** Where the last line break of a file isn't shown as a line, an empty last line needs one more. */
function closed(section: Section, edit: Edit, isAtEnd: boolean): Edit {
  const source = section.source ?? ''
  if (!isAtEnd || source.endsWith('\n') || hasAllLines(section)) return edit
  const next = applyEdit(source, edit)
  return next.endsWith('\n') && edit.at + edit.remove === source.length ? { ...edit, insert: `${edit.insert}\n` } : edit
}

/**
 * The sections if the buffer itself changes as asked: an edit within the
 * current lines of one file, or of whole ones. Its lines aren't compared
 * again yet. Null if removed lines are in the way.
 */
export function editInPlace(sections: Section[], from: number, to: number, insert: string, source: string): Section[] | null {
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
  const next = { ...section, source, isTyped: true, lines: [...section.lines.slice(0, first), ...edited, ...section.lines.slice(last + 1)] }
  const by = insert.length - (to - from)
  return sections.map((s, i) => (i < index ? s : i === index ? next : { ...s, from: s.from + by }))
}

export type Fold = { from: number; to: number }

function runsOf(section: Section): Fold[] {
  if (section.file.kind === 'same') return []
  const rows = rowsOf(section)
  return quietRuns(section.lines).map(({ first, last }) => ({ from: rows[first].from, to: rows[last].to }))
}

/** What to fold: in a file that just came, every unchanged run; in others only what was folded. */
export function foldsAfter(old: Section[], next: Section[], folds: Fold[]): Fold[] {
  return next.flatMap((section) => {
    const before = old.find((s) => s.file.path === section.file.path)
    if (before?.source === undefined || section.source === undefined) return runsOf(section)
    const move = moverBetween(before.source, section.source)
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
  if (parts.length === 0) return []
  const rows = rowsOf(section)
  return quietRuns(section.lines).flatMap((run) => {
    const lines = rows.slice(run.first, run.last + 1)
    return parts.flatMap(({ from, to }) => {
      const inside = lines.filter((r) => r.at >= from && r.at + r.to - r.from <= to)
      return inside.length > 3 ? { from: inside[0].from, to: inside.at(-1)!.to } : []
    })
  })
}

/** A file's removed lines, with where each is in its old text. */
function removedRows({ lines, from }: Section) {
  const rows: { from: number; at: number; length: number }[] = []
  let at = 0
  for (const { kind, text } of lines) {
    if (kind === 'removed') rows.push({ from, at, length: text.length })
    if (kind === 'removed' || kind === 'same') at += text.length + 1
    from += text.length + 1
  }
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
    const { kind } = section.lines[index]
    if (kind === 'same') open = null
    else if (!open) changes.push((open = { path: section.file.path, from, to, lines: { from: now, to: now, old_from: old, old_to: old } }))
    if (kind !== 'removed') now++
    if (kind !== 'added') old++
    if (open) Object.assign(open, { to, lines: { ...open.lines, to: now, old_to: old } })
  }
  return changes
}

/** The changes with any line in a part of the buffer. */
export const changesIn = (sections: Section[], from: number, to: number) =>
  sections.filter((section) => 'now' in section.file && section.from <= to && endOf(section) >= from).flatMap((section) => changesOf(section).filter((change) => change.from <= to && change.to >= from))
