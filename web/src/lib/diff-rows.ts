import { diffLines, diffWordsWithSpace } from 'diff'

export type Span = { text: string; changed: boolean }
export type Line = { number: number; spans: Span[] }
/** One row of a comparison: a line on both sides, or on one only. `same` rows are identical. */
export type DiffRow = { same: boolean; before?: Line; after?: Line }

const endWithNewline = (text: string) => (text === '' || text.endsWith('\n') ? text : `${text}\n`)
const lines = (text: string) => text.replace(/\n$/, '').split('\n')
const plain = (number: number, text: string): Line => ({ number, spans: [{ text, changed: false }] })

/** Compares two texts line by line, marking the changed words of lines that were edited. */
export function diffRows(before: string, after: string): DiffRow[] {
  const rows: DiffRow[] = []
  let oldNumber = 1
  let newNumber = 1
  // A missing final newline isn't a change worth showing.
  const [old, next] = [endWithNewline(before), endWithNewline(after)]
  // Texts with too little in common to compare in time are shown as replaced.
  const parts = diffLines(old, next, { timeout: 1000 }) ?? [
    { added: false, removed: true, value: old },
    { added: true, removed: false, value: next },
  ].filter((part) => part.value)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part.added && !part.removed) {
      for (const text of lines(part.value)) rows.push({ same: true, before: plain(oldNumber++, text), after: plain(newNumber++, text) })
      continue
    }
    const following = parts[i + 1]
    const removed = part.removed ? lines(part.value) : []
    const added = part.added ? lines(part.value) : part.removed && following?.added ? lines(following.value) : []
    if (part.removed && following?.added) i++
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      const row: DiffRow = { same: false }
      if (j < removed.length) row.before = plain(oldNumber++, removed[j])
      if (j < added.length) row.after = plain(newNumber++, added[j])
      if (row.before && row.after) markWords(row.before, row.after, removed[j], added[j])
      rows.push(row)
    }
  }
  return rows
}

/** Lines `from` to `to`, counted from 0 and without the last, that took the place of `old_from` to `old_to`. */
export type ChangedLines = { from: number; to: number; old_from: number; old_to: number }

/** Which lines the changed rows from `start` to `end` are. */
export function linesIn(rows: DiffRow[], start: number, end: number): ChangedLines {
  const run = rows.slice(start, end)
  const from = rows[start - 1]?.after?.number ?? 0
  const old_from = rows[start - 1]?.before?.number ?? 0
  return { from, to: from + run.filter((row) => row.after).length, old_from, old_to: old_from + run.filter((row) => row.before).length }
}

/** How many lines were added and removed, or null if that takes too long to work out. */
export function countLines(before: string, after: string): { added: number; removed: number } | null {
  // A whole file has nothing to be compared with, so it's counted however long that takes.
  if (!before || !after) return { added: after ? lines(after).length : 0, removed: before ? lines(before).length : 0 }
  const parts = diffLines(endWithNewline(before), endWithNewline(after), { timeout: 200 })
  if (!parts) return null
  const sum = (some: typeof parts) => some.reduce((n, part) => n + part.count, 0)
  return { added: sum(parts.filter((p) => p.added)), removed: sum(parts.filter((p) => p.removed)) }
}

/** Longer lines take too long to compare word by word. */
const MAX_WORDS_LENGTH = 5000

function markWords(before: Line, after: Line, oldText: string, newText: string) {
  const words = changedWords(oldText, newText)
  if (!words) return
  before.spans = words.before
  after.spans = words.after
}

/** What changed inside a line; null when too little stayed the same for that to say much, or it is too long. */
export function changedWords(before: string, after: string): { before: Span[]; after: Span[] } | null {
  if (before.length + after.length > MAX_WORDS_LENGTH) return null
  const words = diffWordsWithSpace(before, after)
  const kept = words.filter((w) => !w.added && !w.removed).reduce((n, w) => n + w.value.trim().length, 0)
  // Lines with little in common are a replacement; marking scraps of them only adds noise.
  if (kept < Math.max(before.length, after.length) * 0.35) return null
  return {
    before: words.filter((w) => !w.added).map((w) => ({ text: w.value, changed: !!w.removed })),
    after: words.filter((w) => !w.removed).map((w) => ({ text: w.value, changed: !!w.added })),
  }
}

export type Pick = 'mine' | 'theirs' | 'both'
