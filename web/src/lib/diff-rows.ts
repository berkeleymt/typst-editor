import { compareLines, compareParts, compareWords, type Span } from './compare'

export type Line = { number: number; spans: Span[] }
/** One row of a comparison: a line on both sides, or on one only. `same` rows are identical. */
export type DiffRow = { same: boolean; before?: Line; after?: Line }

/** The text's lines. A missing final newline isn't a change worth showing. */
const linesOf = (text: string) => (text ? text.replace(/\n$/, '').split('\n') : [])
const plain = (text: string): Span[] => [{ text, changed: false }]

/** The changed lines after this many characters of them are shown without their changed words, so that a big rewritten file doesn't freeze the page. */
const MAX_COMPARED = 200_000

/** Compares two texts line by line, marking the changed words of lines that were edited. Side by side, `compareParts` keeps the most lines level. */
export function diffRows(before: string, after: string, compare: typeof compareLines | typeof compareParts = compareLines): DiffRow[] {
  const rows: DiffRow[] = []
  const [old, next] = [linesOf(before), linesOf(after)]
  let [i, j, compared] = [0, 0, 0]
  const keep = (until: number) => {
    for (; i < until; i++, j++) rows.push({ same: true, before: { number: i + 1, spans: plain(old[i]) }, after: { number: j + 1, spans: plain(next[j]) } })
  }
  for (const { fromA, toA, fromB, toB } of compare(old, next)) {
    keep(fromA)
    const [removed, added] = [old.slice(fromA, toA), next.slice(fromB, toB)]
    if (removed.length > 0 && added.length > 0) compared += [...removed, ...added].reduce((n, line) => n + line.length, 0)
    const words = removed.length > 0 && added.length > 0 && compared <= MAX_COMPARED ? compareWords(removed, added) : { before: removed.map(plain), after: added.map(plain) }
    for (let n = 0; n < Math.max(removed.length, added.length); n++) {
      const row: DiffRow = { same: false }
      if (n < removed.length) row.before = { number: ++i, spans: words.before[n] }
      if (n < added.length) row.after = { number: ++j, spans: words.after[n] }
      rows.push(row)
    }
  }
  keep(old.length)
  return rows
}

/** Lines `from` to `to`, counted from 0 and without the last, that took the place of `old_from` to `old_to`. */
export type ChangedLines = { from: number; to: number; old_from: number; old_to: number }

/** How many lines `diffRows` draws as added and removed. For commits, the server counts the same in `compare.rs`. */
export function countLines(before: string, after: string): { added: number; removed: number } {
  const count = { added: 0, removed: 0 }
  for (const { fromA, toA, fromB, toB } of compareLines(linesOf(before), linesOf(after))) {
    count.added += toB - fromB
    count.removed += toA - fromA
  }
  return count
}
