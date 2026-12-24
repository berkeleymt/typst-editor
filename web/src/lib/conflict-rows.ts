import { conflictsIn } from './conflict-markers'
import { type DiffRow, diffRows, type Line } from './diff-rows'

/** One row of a text with conflicts, as its two versions. `starts` is above a conflict: what each side is called, and the line it starts on. */
export type ConflictRow = DiffRow & { starts?: { line: number; mine: string; theirs: string } }

/** Whether a text with a conflict to settle has pieces of markers that are not of a whole one. */
export function hasBrokenMarkers(text: string): boolean {
  const lines = text.split('\n')
  const whole = conflictsIn(lines)
  const rest = lines.filter((_, i) => !whole.some(({ mine, theirs }) => i >= mine - 1 && i < theirs))
  // Text can have such a line of its own, so it only counts if there is nothing else to settle.
  return rest.some((line) => /^(<{4,}|>{4,})/.test(line) || (whole.length === 0 && /^={4,}\s*$/.test(line)))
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
  const nameOn = (line: number) => lines[line - 1].replace(/^\S+ /, '').trimEnd()
  for (const { mine, between, theirs } of conflictsIn(lines)) {
    agree(mine - 1)
    rows.push({ same: false, starts: { line: mine, mine: nameOn(mine), theirs: nameOn(theirs) } })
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
