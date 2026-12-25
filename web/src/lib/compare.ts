import { Change, diff } from '@codemirror/merge'

// Each different part becomes one character, leaving out the halves of longer ones.
const HALVES = [0xd800, 0xe000]
const MOST_PARTS = 0x10000 - (HALVES[1] - HALVES[0])

/**
 * What turns `old` into `next`, two lists of lines or words. Comparing whole
 * texts letter by letter instead would show a long file with a few edits far
 * apart as one big change.
 */
export function compareParts(old: string[], next: string[]): readonly Change[] {
  const letters = new Map<string, string>()
  const letterFor = (part: string) => {
    let letter = letters.get(part)
    if (!letter) letters.set(part, (letter = String.fromCharCode(letters.size < HALVES[0] ? letters.size : letters.size + HALVES[1] - HALVES[0])))
    return letter
  }
  const [a, b] = [old, next].map((parts) => parts.map(letterFor).join(''))
  if (letters.size > MOST_PARTS) return [new Change(0, old.length, 0, next.length)]
  // Up to here, comparing takes a few milliseconds; past it, the result is rougher.
  return diff(a, b, { scanLimit: 2000 }).filter(({ fromA, toA, fromB, toB }) => fromA < toA || fromB < toB)
}

/** The changed lines, to read: as in CodeMirror's own merge view, changes with just a blank line between them are one. */
export function compareLines(old: string[], next: string[]): Change[] {
  const changes: Change[] = []
  for (const change of compareParts(old, next)) {
    const last = changes.at(-1)
    if (last && change.fromA === last.toA + 1 && old[last.toA] === '') changes[changes.length - 1] = new Change(last.fromA, change.toA, last.fromB, change.toB)
    else changes.push(change)
  }
  return changes
}

// Chinese and Japanese don't have spaces between words.
const WORDS = /\n|[^\S\n]+|(?:(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}])[\p{L}\p{M}\p{N}_])+|./gu

export type Span = { text: string; changed: boolean }

/** The words that changed in lines that took the place of others. */
export function compareWords(old: string[], next: string[]): { before: Span[][]; after: Span[][] } {
  const [a, b] = [old, next].map((lines) => lines.join('\n').match(WORDS) ?? [])
  const changes = compareParts(a, b)
  return {
    before: spansIn(a, changes.map(({ fromA, toA }) => [fromA, toA])),
    after: spansIn(b, changes.map(({ fromB, toB }) => [fromB, toB])),
  }
}

/** The lines these words are in, with the ranges of them that changed. */
function spansIn(words: string[], changed: [from: number, to: number][]): Span[][] {
  const lines: Span[][] = [[]]
  let at = 0
  words.forEach((word, i) => {
    while (at < changed.length && changed[at][1] <= i) at++
    const isChanged = at < changed.length && changed[at][0] <= i
    if (word === '\n') return void lines.push([])
    const last = lines.at(-1)!.at(-1)
    if (last?.changed === isChanged) last.text += word
    else lines.at(-1)!.push({ text: word, changed: isChanged })
  })
  return lines.map((spans) => {
    const lengthOf = (some: Span[]) => some.reduce((n, { text }) => n + text.trim().length, 0)
    // Lines with little in common are a replacement; marking scraps of them only adds noise.
    const isNew = lengthOf(spans.filter(({ changed }) => !changed)) < lengthOf(spans) * 0.35
    return isNew || spans.length === 0 ? [{ text: spans.map(({ text }) => text).join(''), changed: false }] : spans
  })
}
