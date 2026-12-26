import { compareLines, compareParts, compareWords, type Span } from './compare'

export type Line = { number: number; spans: Span[] }
/** One row of a comparison: a line on both sides, or on one only. `same` rows are identical. */
export type DiffRow = { same: boolean; before?: Line; after?: Line }

/** The text's lines. A missing final newline isn't a change worth showing. */
const linesOf = (text: string) => (text ? text.replace(/\n$/, '').split('\n') : [])
const plain = (text: string): Span[] => [{ text, changed: false }]

/** The changed lines after this many characters of them are shown without their changed words, so that a big rewritten file doesn't freeze the page. */
const MAX_COMPARED = 200_000

/** A run of lines that are the same on both sides, or of old ones and the new ones that took their place. */
export type DiffBlock = { same: boolean; before: Line[]; after: Line[] }

/** Compares two texts line by line, marking the changed words of lines that were edited. */
export function diffBlocks(before: string, after: string, compare: typeof compareLines | typeof compareParts = compareLines): DiffBlock[] {
  const blocks: DiffBlock[] = []
  const [old, next] = [linesOf(before), linesOf(after)]
  let [i, j, compared] = [0, 0, 0]
  const add = (same: boolean, before: Span[][], after: Span[][]) => {
    if (before.length + after.length > 0) blocks.push({ same, before: before.map((spans) => ({ number: ++i, spans })), after: after.map((spans) => ({ number: ++j, spans })) })
  }
  const keep = (until: number) => {
    const same = old.slice(i, until).map(plain)
    add(true, same, same)
  }
  for (const { fromA, toA, fromB, toB } of compare(old, next)) {
    keep(fromA)
    const [removed, added] = [old.slice(fromA, toA), next.slice(fromB, toB)]
    const isEdited = removed.length > 0 && added.length > 0
    if (isEdited) compared += [...removed, ...added].reduce((n, line) => n + line.length, 0)
    const words = isEdited && compared <= MAX_COMPARED ? compareWords(removed, added) : { before: removed.map(plain), after: added.map(plain) }
    add(false, words.before, words.after)
  }
  keep(old.length)
  return blocks
}

/** The same as rows, with both sides of a block next to each other. Side by side, `compareParts` keeps the most lines level. */
export const diffRows = (before: string, after: string, compare: typeof compareLines | typeof compareParts = compareLines): DiffRow[] =>
  diffBlocks(before, after, compare).flatMap(({ same, before, after }) => Array.from({ length: Math.max(before.length, after.length) }, (_, n) => ({ same, before: before[n], after: after[n] })))

/** Lines `from` to `to`, counted from 0 and without the last, that took the place of `old_from` to `old_to`. */
export type ChangedLines = { from: number; to: number; old_from: number; old_to: number }

export type LineCount = { added: number; removed: number }

/** How many lines `diffRows` draws as added and removed. */
export function countLines(before: string, after: string): LineCount {
  const count = { added: 0, removed: 0 }
  for (const { fromA, toA, fromB, toB } of compareLines(linesOf(before), linesOf(after))) {
    count.added += toB - fromB
    count.removed += toA - fromA
  }
  return count
}
