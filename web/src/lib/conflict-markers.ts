/** A conflict in a file's text, by its three marker lines, counting from 1. */
export type Marked = { mine: number; between: number; theirs: number }

const SIZE = 7

/** How long a marker line's marker is, or 0. They are longer than usual around text that has lines like them. */
const run = (line: string, marker: RegExp) => marker.exec(line)?.[1].length ?? 0
const MINE = /^(<+) /
const BETWEEN = /^(=+)\s*$/
const THEIRS = /^(>+) /

/** The conflicts in a text that have all of their markers. */
export function conflictsIn(lines: Iterable<string>): Marked[] {
  const found: Marked[] = []
  let size = 0
  let mine = 0
  let between = 0
  let line = 0
  for (const text of lines) {
    line++
    const start = run(text, MINE)
    if (start >= (size || SIZE)) [size, mine, between] = [start, line, 0]
    else if (size && !between && run(text, BETWEEN) === size) between = line
    else if (size && run(text, THEIRS) === size) {
      if (between) found.push({ mine, between, theirs: line })
      size = 0
    }
  }
  return found
}

/** The text for Typst, with this session's side of each conflict. In Typst code the rest of one is comments, so that every line keeps its number. */
export function mineOnly(text: string, isCode: boolean): string {
  if (!text.includes('<'.repeat(SIZE))) return text
  const raw = text.split('\n')
  const conflicts = conflictsIn(raw)
  if (conflicts.length === 0) return text
  const lines: (string | null)[] = raw
  const instead = isCode ? '//' : null
  for (const { mine, between, theirs } of conflicts) {
    lines[mine - 1] = instead
    lines.fill(instead, between - 1, theirs)
  }
  return lines.filter((line) => line !== null).join('\n')
}
