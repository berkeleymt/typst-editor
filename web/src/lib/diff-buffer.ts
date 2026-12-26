import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

import { type ChangedLines, diffRows, type DiffRow, type Line } from './diff-rows'
import { isLive, type Parts, partsOf, type Shown } from './excerpts'
import type { TextId } from './view'

/** A text that can be typed in, shared with everyone who has it open. `awareness` has their cursors in it. */
export type LiveText = { id: { document: string }; text: Y.Text; awareness: Awareness }
/** A text that never changes. */
export type FrozenText = { id: Exclude<TextId, { document: string }>; text: string }

/** What the buffer shows of a file: its text or parts of it, what changed in it, or a line that says why that isn't shown. */
export type FileContent<Now extends LiveText | FrozenText = LiveText | FrozenText> =
  | { kind: 'same'; now: Shown<Now> }
  | { kind: 'added'; now: Shown<Now> }
  | { kind: 'changed'; before: FrozenText; now: Shown<Now> }
  | { kind: 'deleted'; before: FrozenText }
  /** `id` is of the text there is, for coming back to the file. */
  | { kind: 'note'; note: string; id?: FrozenText['id'] }

export type BufferFile<Now extends LiveText | FrozenText = LiveText | FrozenText> = FileContent<Now> & {
  path: string
  /** Where it was, if it moved. */
  from?: string | null
  counts?: { added: number; removed: number } | null
  /** What happened to it, if `counts` don't say so. */
  status?: 'Added' | 'Changed' | 'Deleted' | 'Resolved a conflict'
  canEdit?: boolean
  /** More of it is still to come. */
  isLoading?: boolean
  /** What to draw for an image. */
  images?: { before: Blob | null; after: Blob | null }
}

export const liveOf = (file: BufferFile): LiveText | null => ('now' in file && isLive(file.now) ? file.now : null)
/** A file's text before the change. One that wasn't there had none. */
export const oldTextOf = (file: BufferFile): string => ('before' in file ? file.before.text : '')
export const liveTextOf = (file: BufferFile): Y.Text | null => liveOf(file)?.text ?? null

/** Without carriage returns, which editors and shared texts don't have. */
export const unixLines = (text: string) => text.replace(/\r\n?/g, '\n')

/** A file's text at a moment, and which parts of it are shown. */
export type Source = { text: string; parts: Parts }

/** What the file has at this moment: an empty text when it was deleted, and nothing when only a note is there. */
export function sourceOf(file: BufferFile): Source | undefined {
  if (file.kind === 'note') return undefined
  return file.kind === 'deleted' ? { text: '', parts: 'all' } : { text: file.now.text.toString(), parts: partsOf(file.now) }
}

/** What isn't shown just above a line: that much of the file's text, which has that many lines. */
export type Gap = { length: number; lines: number }

/** A run of changed lines. Its removed lines are in the buffer only while it is open. */
export type Change = { lines: ChangedLines; removed: BufferLine[]; isOpen: boolean }

export type BufferLine = {
  /** `file` is all there is of a closed file: its path. */
  kind: 'same' | 'added' | 'removed' | 'note' | 'file'
  text: string
  number?: number
  /** Where the changed words are in `text`. */
  words: { from: number; to: number }[]
  gap?: Gap
  /** The change it is part of. */
  change?: Change
}

/** The file's lines as they are in the buffer when it has `source`, with removed ones above the ones that took their place, and all of its changes. */
export function linesOf(file: BufferFile, source = sourceOf(file), isOpen: (lines: ChangedLines) => boolean = () => true): { lines: BufferLine[]; changes: Change[] } {
  const all = allLinesOf(file, source?.text ?? '', isOpen)
  return !source || source.parts === 'all' ? all : { ...all, lines: linesIn(all.lines, source.parts) }
}

/** The lines in these parts of the text. A removed line is with the one below it. */
function linesIn(lines: BufferLine[], parts: Exclude<Parts, 'all'>): BufferLine[] {
  const shown: BufferLine[] = []
  let at = 0
  let part = 0
  let gap: Gap | undefined
  let removed: BufferLine[] = []
  let isShown = true
  for (const line of lines) {
    if (line.kind === 'removed') {
      removed.push(line)
      continue
    }
    while (part < parts.length - 1 && parts[part].to < at) part++
    const { from, to } = parts[part]
    isShown = from <= at && at <= to
    if (isShown) {
      const [first, ...rest] = [...removed, line]
      shown.push(gap ? { ...first, gap } : first, ...rest)
      gap = undefined
    } else {
      gap ??= { length: 0, lines: 0 }
      gap = { length: gap.length + line.text.length + 1, lines: gap.lines + 1 }
    }
    at += line.text.length + 1
    removed = []
  }
  return isShown ? [...shown, ...removed] : shown
}

function allLinesOf(file: BufferFile, source: string, isOpen: (lines: ChangedLines) => boolean): { lines: BufferLine[]; changes: Change[] } {
  if (file.kind === 'note') return { lines: [{ kind: 'note', text: file.note, words: [] }], changes: [] }
  if (file.kind === 'same') return { lines: source.split('\n').map((text, i) => ({ kind: 'same', text, number: i + 1, words: [] })), changes: [] }
  const lines: BufferLine[] = []
  const changes: Change[] = []
  let [now, old] = [0, 0]
  let run: DiffRow[] = []
  const endRun = () => {
    if (run.length === 0) return
    const [removed, added] = [run.flatMap(({ before }) => before ?? []), run.flatMap(({ after }) => after ?? [])]
    const place = { from: now, to: (now += added.length), old_from: old, old_to: (old += removed.length) }
    const change: Change = { lines: place, removed: [], isOpen: file.kind === 'deleted' || isOpen(place) }
    change.removed = removed.map((line) => ({ ...lineOf(line, 'removed'), change }))
    changes.push(change)
    if (change.isOpen) lines.push(...change.removed)
    lines.push(...added.map((line) => ({ ...lineOf(line, 'added'), change })))
    run = []
  }
  for (const row of diffRows(oldTextOf(file), source)) {
    if (!row.same) {
      run.push(row)
      continue
    }
    endRun()
    now++
    old++
    if (row.after) lines.push(lineOf(row.after, 'same'))
  }
  endRun()
  // After its last line break, a text has one more line to type in.
  if (file.kind !== 'deleted' && (source === '' || source.endsWith('\n'))) lines.push({ kind: 'same', text: '', number: now + 1, words: [] })
  return { lines, changes }
}

function lineOf({ number, spans }: Line, kind: BufferLine['kind']): BufferLine {
  const words: BufferLine['words'] = []
  let at = 0
  for (const { text, changed } of spans) {
    if (changed) words.push({ from: at, to: at + text.length })
    at += text.length
  }
  return { kind, number, text: spans.map((s) => s.text).join(''), words }
}

const CONTEXT = 3

/** Long runs of unchanged lines away from any change, as first and last line index. The empty line at the end of a text stays out of them. */
export function quietRuns(lines: BufferLine[], changes: Change[]): { first: number; last: number }[] {
  const runs: { first: number; last: number }[] = []
  // A closed change without lines of its own is between two lines.
  const between = new Set(changes.flatMap(({ lines: { from, to }, isOpen }) => (from === to && !isOpen ? [from + 1] : [])))
  const count = lines.length > 1 && lines.at(-1)!.text === '' ? lines.length - 1 : lines.length
  // The top and the bottom are as changes just far enough away to have none of their lines around them in here.
  let start = -CONTEXT
  const end = (stop: number, next: number) => {
    const [first, last] = [start + CONTEXT, stop - 1 - CONTEXT]
    // Folding a line or two saves nothing.
    if (last - first >= 3) runs.push({ first, last })
    start = next
  }
  for (let i = 0; i < count; i++) {
    if (lines[i].kind !== 'same') end(i, i + 1)
    else if (between.has(lines[i].number!)) end(i, i)
  }
  end(count + CONTEXT, count)
  return runs
}
