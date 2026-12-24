import { conflictsIn } from './conflict-markers'
import { type DiffRow, diffRows, type Line } from './diff-rows'

/** One row of a text with conflicts, as its two versions. `starts` is above a conflict: what each side is called, and the line it starts on. */
export type ConflictRow = DiffRow & { starts?: { line: number; mine: string; theirs: string } }

/** What a marker line, counting from 1, calls its side. */
const nameOn = (lines: string[], line: number) => lines[line - 1].replace(/^\S+ /, '').trimEnd()

const sizeOf = (line: string) => /^(<+|>+)/.exec(line)?.[0].length ?? 0

/** Whether a text with a conflict to settle has pieces of markers that are not of a whole one. */
export function hasBrokenMarkers(text: string): boolean {
  const lines = text.split('\n')
  const whole = conflictsIn(lines)
  const rest = lines.filter((_, i) => !whole.some(({ mine, theirs }) => i >= mine - 1 && i < theirs))
  if (whole.length === 0) return rest.some((line) => /^(<{4,}|>{4,}|={4,}\s*$)/.test(line))
  // Text can have lines like these of its own, but shorter than the markers, and not with the names on them.
  const markers = whole.flatMap(({ mine, theirs }) => [mine, theirs])
  const sizes = new Set(markers.map((line) => sizeOf(lines[line - 1])))
  const names = new Set(markers.map((line) => nameOn(lines, line)))
  return rest.some((line, i) => sizes.has(sizeOf(line)) || (sizeOf(line) >= 4 && names.has(nameOn(rest, i + 1))))
}

/** The two versions in a text with conflicts, line by line. The lines are counted in each version. */
export function conflictRows(text: string): ConflictRow[] {
  const lines = text.replace(/\n$/, '').split('\n')
  const rows: ConflictRow[] = []
  let [mineAt, theirsAt, done] = [1, 1, 0]
  const agree = (until: number) => {
    for (const text of lines.slice(done, until)) {
      const spans = [{ text, changed: false }]
      rows.push({ same: true, before: { number: mineAt++, spans }, after: { number: theirsAt++, spans } })
    }
  }
  for (const { mine, between, theirs } of conflictsIn(lines)) {
    agree(mine - 1)
    rows.push({ same: false, starts: { line: mine, mine: nameOn(lines, mine), theirs: nameOn(lines, theirs) } })
    const sides = [lines.slice(mine, between - 1), lines.slice(between, theirs - 1)]
    const from = (line: Line | undefined, start: number) => line && { ...line, number: line.number + start - 1 }
    // Each line ends, so that an empty last one counts.
    const [ours, others] = sides.map((side) => side.map((line) => `${line}\n`).join(''))
    for (const row of diffRows(ours, others)) rows.push({ same: row.same, before: from(row.before, mineAt), after: from(row.after, theirsAt) })
    mineAt += sides[0].length
    theirsAt += sides[1].length
    done = theirs
  }
  agree(lines.length)
  return rows
}
