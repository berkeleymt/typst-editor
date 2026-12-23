import type * as Y from 'yjs'

import { diffRows, type DiffRow, type Line } from './diff-rows'

/** A file in the buffer: what changed in it, or a line that says why that isn't shown. */
export type BufferFile = {
  path: string
  /** Where it was, if it moved. */
  from?: string | null
  counts?: { added: number; removed: number } | null
  canEdit?: boolean
  /** More of it is still to come. */
  isLoading?: boolean
  /** Where its text before the changes is. */
  base?: { path: string; commit: string }
  /** What to draw for an image. */
  images?: { before: Blob | null; after: Blob | null }
} & (
  | {
      before: string
      after: string
      /** The shared text that `after` was read from, if the file can be changed here. */
      live?: Y.Text
      /** The id of `live`. */
      document?: string
    }
  | { note: string }
)

export type BufferLine = {
  kind: 'same' | 'added' | 'removed' | 'note'
  text: string
  number?: number
  /** Where the changed words are in `text`. */
  words: { from: number; to: number }[]
}

/** The file's lines as they are in the buffer: removed ones above the ones that took their place. */
export function linesOf(file: BufferFile): BufferLine[] {
  if ('note' in file) return [{ kind: 'note', text: file.note, words: [] }]
  const lines: BufferLine[] = []
  let run: DiffRow[] = []
  const endRun = () => {
    for (const { before } of run) if (before) lines.push(lineOf(before, 'removed'))
    for (const { after } of run) if (after) lines.push(lineOf(after, 'added'))
    run = []
  }
  for (const row of diffRows(file.before, file.after)) {
    if (!row.same) {
      run.push(row)
      continue
    }
    endRun()
    if (row.after) lines.push(lineOf(row.after, 'same'))
  }
  endRun()
  // Somewhere to type in an empty file.
  if (file.live && file.after === '') lines.push({ kind: 'added', text: '', number: 1, words: [] })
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
