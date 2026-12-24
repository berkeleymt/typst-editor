import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

import { diffRows, type DiffRow, type Line } from './diff-rows'
import { type Parts, partsOf, type Shown } from './excerpts'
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
  /** Only its header is shown. */
  | { kind: 'closed'; id: FrozenText['id'] }

export type BufferFile<Now extends LiveText | FrozenText = LiveText | FrozenText> = FileContent<Now> & {
  path: string
  /** Where it was, if it moved. */
  from?: string | null
  counts?: { added: number; removed: number } | null
  canEdit?: boolean
  /** More of it is still to come. */
  isLoading?: boolean
  /** What to draw for an image. */
  images?: { before: Blob | null; after: Blob | null }
}

const isLive = (text: LiveText | FrozenText): text is LiveText => typeof text.text !== 'string'

export const liveOf = (file: BufferFile): LiveText | null => ('now' in file && isLive(file.now) ? file.now : null)
export const liveTextOf = (file: BufferFile): Y.Text | null => liveOf(file)?.text ?? null

/** Without carriage returns, which editors and shared texts don't have. */
export const unixLines = (text: string) => text.replace(/\r\n?/g, '\n')

/** A file's text at a moment, and which parts of it are shown. */
export type Source = { text: string; parts: Parts }

/** What the file has at this moment: an empty text when it was deleted, and nothing when only a note is there. */
export function sourceOf(file: BufferFile): Source | undefined {
  if (file.kind === 'note' || file.kind === 'closed') return undefined
  return file.kind === 'deleted' ? { text: '', parts: 'all' } : { text: file.now.text.toString(), parts: partsOf(file.now) }
}

/** What isn't shown just above a line: that much of the file's text, which has that many lines, in place of `before` lines of the old text. */
export type Gap = { length: number; lines: number; before: number }

export type BufferLine = {
  kind: 'same' | 'added' | 'removed' | 'note' | 'closed'
  text: string
  number?: number
  /** Where the changed words are in `text`. */
  words: { from: number; to: number }[]
  gap?: Gap
}

/** The file's lines as they are in the buffer when it has `source`: removed ones above the ones that took their place. */
export function linesOf(file: BufferFile, source = sourceOf(file)): BufferLine[] {
  const lines = allLinesOf(file, source?.text ?? '')
  return !source || source.parts === 'all' ? lines : linesIn(lines, source.parts)
}

/** The lines in these parts of the text. A removed line is with the one below it. */
function linesIn(lines: BufferLine[], parts: Exclude<Parts, 'all'>): BufferLine[] {
  const shown: BufferLine[] = []
  const lastCurrent = lines.findLastIndex(({ kind }) => kind !== 'removed')
  let at = 0
  let part = 0
  let gap: Gap | undefined
  let removed: BufferLine[] = []
  let isShown = true
  lines.forEach((line, i) => {
    if (line.kind === 'removed') return void removed.push(line)
    while (part < parts.length - 1 && parts[part].to < at) part++
    const { from, to } = parts[part]
    // The last line break isn't a line of its own among changes.
    isShown = (from <= at && at <= to) || (i === lastCurrent && to >= at)
    if (isShown) {
      const [first, ...rest] = [...removed, line]
      shown.push(gap ? { ...first, gap } : first, ...rest)
      gap = undefined
    } else {
      gap ??= { length: 0, lines: 0, before: 0 }
      gap = { length: gap.length + line.text.length + 1, lines: gap.lines + 1, before: gap.before + removed.length + (line.kind === 'same' ? 1 : 0) }
    }
    at += line.text.length + 1
    removed = []
  })
  return isShown ? [...shown, ...removed] : shown
}

function allLinesOf(file: BufferFile, source: string): BufferLine[] {
  if (file.kind === 'note') return [{ kind: 'note', text: file.note, words: [] }]
  // Every file has a line of its own, for where it starts.
  if (file.kind === 'closed') return [{ kind: 'closed', text: '', words: [] }]
  if (file.kind === 'same') return source.split('\n').map((text, i) => ({ kind: 'same', text, number: i + 1, words: [] }))
  const lines: BufferLine[] = []
  let run: DiffRow[] = []
  const endRun = () => {
    for (const { before } of run) if (before) lines.push(lineOf(before, 'removed'))
    for (const { after } of run) if (after) lines.push(lineOf(after, 'added'))
    run = []
  }
  for (const row of diffRows('before' in file ? file.before.text : '', source)) {
    if (!row.same) {
      run.push(row)
      continue
    }
    endRun()
    if (row.after) lines.push(lineOf(row.after, 'same'))
  }
  endRun()
  // Somewhere to type in an empty file.
  if (liveTextOf(file) && source === '') lines.push({ kind: 'added', text: '', number: 1, words: [] })
  return lines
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

/** Long runs of unchanged lines away from any change, as first and last line index. */
export function quietRuns(lines: BufferLine[]): { first: number; last: number }[] {
  const runs: { first: number; last: number }[] = []
  let start = 0
  const end = (stop: number) => {
    const first = start === 0 ? 0 : start + CONTEXT
    const last = stop === lines.length ? stop - 1 : stop - 1 - CONTEXT
    // Folding a line or two saves nothing.
    if (last - first >= 3) runs.push({ first, last })
  }
  lines.forEach((line, i) => {
    if (line.kind === 'same') return
    end(i)
    start = i + 1
  })
  end(lines.length)
  return runs
}
