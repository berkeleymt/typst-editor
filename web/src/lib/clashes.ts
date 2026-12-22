import { diffLines } from 'diff'
import { diff3Merge, diffIndices } from 'node-diff3'

export type Pick = 'mine' | 'theirs' | 'both'
/** A piece of a file changed in two places: text there is no doubt about, or two versions of the same lines. */
export type Part = { kind: 'agreed'; text: string } | { kind: 'clash'; key: string; mine: string; theirs: string }
export type Clash = Extract<Part, { kind: 'clash' }>
/** What someone decided about a clash. The texts are as shown in an editor: no final newline. */
export type Choice = { mine?: string; theirs?: string; pick?: Pick }
/** By the clash's key. */
export type Choices = Record<string, Choice>

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/** Past this many pairs of equal lines to weigh, a three-way merge can hold up the page for a second or more. */
const MAX_PAIRS = 400_000

/** How many pairs of equal lines a diff of `a` against `b` weighs: a lot for files with many repeated rows. */
function pairsIn(a: string[], b: string[]) {
  const counts = new Map<string, number>()
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1)
  let pairs = 0
  for (const line of b) pairs += counts.get(line) ?? 0
  return pairs
}

type Piece = { kind: 'agreed'; text: string } | { kind: 'clash'; mine: string; theirs: string; at: number }

/** Whether every change replaces lines with as many others. The same length isn't enough: added and removed lines can cancel out. */
const keepsLines = (base: string[], side: string[]) => diffIndices(base, side).every((c) => c.buffer1[1] === c.buffer2[1])

/**
 * Takes the lines at either end of a clash that only one side changed, or
 * both the same way: they aren't in doubt, though they touch lines that are.
 * Only if neither side added or removed lines, as otherwise there's no telling
 * which line became which. `at` is the clash's first line in this session's version.
 */
function narrowed(mine: string[], base: string[], theirs: string[], at: number): Piece[] {
  const settled = (m: string, o: string, t: string) => (m === t || o === m ? t : o === t ? m : null)
  let start = 0
  let end = mine.length
  const before: string[] = []
  const after: string[] = []
  if (keepsLines(base, mine) && keepsLines(base, theirs)) {
    for (; start < end; start++) {
      const line = settled(mine[start], base[start], theirs[start])
      if (line === null) break
      before.push(line)
    }
    for (; end > start; end--) {
      const line = settled(mine[end - 1], base[end - 1], theirs[end - 1])
      if (line === null) break
      after.push(line)
    }
  }
  const middle = (lines: string[]) => lines.slice(start, lines.length - (mine.length - end)).join('')
  const [m, o, t] = [middle(mine), middle(base), middle(theirs)]
  const text = settled(m, o, t)
  return [
    { kind: 'agreed', text: before.join('') },
    text === null ? { kind: 'clash', mine: m, theirs: t, at: at + start } : { kind: 'agreed', text },
    { kind: 'agreed', text: after.reverse().join('') },
  ]
}

function piecesOf(base: string | null, mine: string, theirs: string): Piece[] {
  if (base === null) {
    const pieces: Piece[] = []
    const changes = diffLines(mine, theirs)
    let at = 0
    for (let i = 0; i < changes.length; i++) {
      const { removed, added, value } = changes[i]
      if (removed && changes[i + 1]?.added) pieces.push({ kind: 'clash', mine: value, theirs: changes[++i].value, at })
      else if (removed) pieces.push({ kind: 'clash', mine: value, theirs: '', at })
      else if (added) pieces.push({ kind: 'clash', mine: '', theirs: value, at })
      else pieces.push({ kind: 'agreed', text: value })
      if (!added) at += linesOf(value).length
    }
    return pieces
  }
  let [a, o, b] = [linesOf(mine), linesOf(base), linesOf(theirs)]
  // Lines the same at the start or end of all three are left out of the merge, which is slow on long files.
  let start = 0
  while (start < a.length && start < o.length && start < b.length && a[start] === o[start] && o[start] === b[start]) start++
  let end = 0
  while (
    end < a.length - start && end < o.length - start && end < b.length - start &&
    a.at(-1 - end) === o.at(-1 - end) && o.at(-1 - end) === b.at(-1 - end)
  )
    end++
  const head = { kind: 'agreed', text: a.slice(0, start).join('') } as const
  const tail = { kind: 'agreed', text: a.slice(a.length - end).join('') } as const
  ;[a, o, b] = [a.slice(start, a.length - end), o.slice(start, o.length - end), b.slice(start, b.length - end)]
  // Too slow to work out part by part: what changed is settled in one piece.
  if (pairsIn(a, o) + pairsIn(b, o) > MAX_PAIRS) return [head, { kind: 'clash', mine: a.join(''), theirs: b.join(''), at: start }, tail]
  return [
    head,
    ...diff3Merge(a, o, b).flatMap(({ ok, conflict }): Piece[] =>
      conflict ? narrowed(conflict.a, conflict.o, conflict.b, start + conflict.aIndex) : [{ kind: 'agreed', text: (ok ?? []).join('') }],
    ),
    tail,
  ]
}

/** Cuts a file into what merges by itself and what clashes. Without `base`, every difference is a clash. */
export function partsOf(base: string | null, mine: string, theirs: string): Part[] {
  const pieces: Piece[] = []
  for (const piece of piecesOf(base, mine, theirs)) {
    const last = pieces.at(-1)
    if (piece.kind === 'agreed' && !piece.text) continue
    if (piece.kind === 'agreed' && last?.kind === 'agreed') last.text += piece.text
    else pieces.push({ ...piece })
  }
  // Keys are made from the texts, so that a choice survives a change to another part of the file.
  // Clashes with the same texts are told apart by where they are in this session's version. Their
  // choices are dropped when that version changes, as they could end up on the wrong one.
  const textsOf = (c: { mine: string; theirs: string }) => JSON.stringify([c.mine, c.theirs])
  const count = new Map<string, number>()
  for (const piece of pieces) if (piece.kind === 'clash') count.set(textsOf(piece), (count.get(textsOf(piece)) ?? 0) + 1)
  const version = hashOf(mine)
  return pieces.map((piece) => {
    if (piece.kind === 'agreed') return piece
    const { at, ...clash } = piece
    const texts = textsOf(clash)
    return { ...clash, key: count.get(texts)! > 1 ? `${version}:${at}:${texts}` : texts }
  })
}

function hashOf(text: string) {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return hash
}

export const shownText = (text: string) => text.replaceAll('\r\n', '\n').replace(/\n$/, '')

/** The whole file with each clash settled as chosen. Every clash needs a pick. */
export function settledText(parts: Part[], choices: Choices) {
  const eol = parts.some((p) => (p.kind === 'agreed' ? p.text : p.mine + p.theirs).includes('\r\n')) ? '\r\n' : '\n'
  const chosen = (original: string, shown = shownText(original)) => {
    if (shown === shownText(original)) return original
    if (shown === '') return ''
    return shown.replaceAll('\n', eol) + (original && !original.endsWith('\n') ? '' : eol)
  }
  const pieces = parts.flatMap((part) => {
    if (part.kind === 'agreed') return part.text
    const { mine, theirs, pick } = choices[part.key] ?? {}
    return [pick !== 'theirs' && chosen(part.mine, mine), pick !== 'mine' && chosen(part.theirs, theirs)].filter((t) => t !== false)
  })
  return pieces.reduce((all, piece) => (piece && all && !all.endsWith('\n') ? all + eol : all) + piece, '')
}
