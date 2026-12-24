import type { Text } from '@codemirror/state'

export type Position = { line: number; character: number }
export type Range = { start: Position; end: Position }

export function offsetAt(doc: Text, { line, character }: Position) {
  const { from, to } = doc.line(Math.min(line + 1, doc.lines))
  return Math.min(from + character, to)
}

export function positionAt(doc: Text, offset: number): Position {
  const { number, from } = doc.lineAt(offset)
  return { line: number - 1, character: offset - from }
}
