import type { Text } from '@codemirror/state'

/** A conflict in a file's text, by its three marker lines, counting from 1. */
export type Marked = { mine: number; between: number; theirs: number }

const MINE = '<<<<<<< '
const BETWEEN = '======='
const THEIRS = '>>>>>>> '

/** The conflicts in a text that have all of their markers. */
export function conflictsIn(lines: Iterable<string>): Marked[] {
  const found: Marked[] = []
  let mine = 0
  let between = 0
  let line = 0
  for (const text of lines) {
    line++
    if (text.startsWith(MINE)) [mine, between] = [line, 0]
    else if (mine && !between && text.trimEnd() === BETWEEN) between = line
    else if (mine && text.startsWith(THEIRS)) {
      if (between) found.push({ mine, between, theirs: line })
      mine = between = 0
    }
  }
  return found
}

export const conflictsOf = (doc: Text) => conflictsIn(doc.iterLines())

/** The text for Typst, with this session's side of each conflict. In Typst code the rest of one is comments, so that every line keeps its number. */
export function mineOnly(text: string, isCode: boolean): string {
  if (!text.includes(MINE)) return text
  const lines: (string | null)[] = text.split('\n')
  const instead = isCode ? '//' : null
  for (const { mine, between, theirs } of conflictsIn(text.split('\n'))) {
    lines[mine - 1] = instead
    lines.fill(instead, between - 1, theirs)
  }
  return lines.filter((line) => line !== null).join('\n')
}
