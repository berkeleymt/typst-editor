import type * as Y from 'yjs'

import { diffRows, type DiffRow, type Line } from './diff-rows'
import type { TextId } from './view'

/** A text that can be typed in, shared with everyone who has it open. */
export type LiveText = { id: { document: string }; text: Y.Text }
/** A text that never changes. */
export type FrozenText = { id: Exclude<TextId, { document: string }>; text: string }

/** What the buffer shows of a file: all of its text, what changed in it, or a line that says why that isn't shown. */
export type FileContent<Now extends LiveText | FrozenText = LiveText | FrozenText> =
  | { kind: 'same'; now: Now }
  | { kind: 'added'; now: Now }
  | { kind: 'changed'; before: FrozenText; now: Now }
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

export const liveTextOf = (file: BufferFile): Y.Text | null => ('now' in file && isLive(file.now) ? file.now.text : null)

/** The file's text at this moment: empty when it was deleted, and not there when only a note is. */
export function sourceOf(file: BufferFile): string | undefined {
  if (file.kind === 'note' || file.kind === 'closed') return undefined
  return file.kind === 'deleted' ? '' : file.now.text.toString()
}

export type BufferLine = {
  kind: 'same' | 'added' | 'removed' | 'note' | 'closed'
  text: string
  number?: number
  /** Where the changed words are in `text`. */
  words: { from: number; to: number }[]
}

/** The file's lines as they are in the buffer when its text is `source`: removed ones above the ones that took their place. */
export function linesOf(file: BufferFile, source = sourceOf(file) ?? ''): BufferLine[] {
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
