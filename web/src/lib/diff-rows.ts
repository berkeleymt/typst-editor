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
  const parts = diffLines(endWithNewline(before), endWithNewline(after))
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part.added && !part.removed) {
      for (const text of lines(part.value)) rows.push({ same: true, before: plain(oldNumber++, text), after: plain(newNumber++, text) })
      continue
    }
    const next = parts[i + 1]
    const removed = part.removed ? lines(part.value) : []
    const added = part.added ? lines(part.value) : part.removed && next?.added ? lines(next.value) : []
    if (part.removed && next?.added) i++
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

/** How many lines were added and removed, or null if that takes too long to work out. */
export function countLines(before: string, after: string): { added: number; removed: number } | null {
  const parts = diffLines(endWithNewline(before), endWithNewline(after), { timeout: 200 })
  if (!parts) return null
  const sum = (some: typeof parts) => some.reduce((n, part) => n + part.count, 0)
  return { added: sum(parts.filter((p) => p.added)), removed: sum(parts.filter((p) => p.removed)) }
}

function markWords(before: Line, after: Line, oldText: string, newText: string) {
  const words = diffWordsWithSpace(oldText, newText)
  const kept = words.filter((w) => !w.added && !w.removed).reduce((n, w) => n + w.value.trim().length, 0)
  // Lines with little in common are a replacement; marking scraps of them only adds noise.
  if (kept < Math.max(oldText.length, newText.length) * 0.35) return
  before.spans = words.filter((w) => !w.added).map((w) => ({ text: w.value, changed: !!w.removed }))
  after.spans = words.filter((w) => !w.removed).map((w) => ({ text: w.value, changed: !!w.added }))
}

export type Pick = 'mine' | 'theirs' | 'both'

/** The changes in a comparison: each is the row it starts at and its rows. */
export function changesIn(rows: DiffRow[]): { start: number; rows: DiffRow[] }[] {
  const found: { start: number; rows: DiffRow[] }[] = []
  rows.forEach((row, i) => {
    if (row.same) return
    if (i > 0 && !rows[i - 1].same) found.at(-1)!.rows.push(row)
    else found.push({ start: i, rows: [row] })
  })
  return found
}
