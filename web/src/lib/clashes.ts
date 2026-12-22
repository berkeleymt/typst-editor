import { type Change, diff } from '@codemirror/merge'
import { diffLines } from 'diff'

export type Pick = 'mine' | 'theirs' | 'both'
/** A piece of a file changed in two places: text there is no doubt about, or two versions of the same lines. */
export type Part = { kind: 'agreed'; text: string } | { kind: 'clash'; key: string; mine: string; theirs: string }
export type Clash = Extract<Part, { kind: 'clash' }>
/** What someone decided about a clash. The texts are as shown in an editor: no final newline. */
export type Choice = { mine?: string; theirs?: string; pick?: Pick }
/** By the clash's key. */
export type Choices = Record<string, Choice>

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/**
 * Where `side` differs from `base`, in lines. Each line is compared as one
 * character, by a diff that stays quick with many repeated rows, which
 * line-based ones don't. Null if there are more different lines than characters.
 */
function changesIn(base: string[], side: string[]): readonly Change[] | null {
  const ids = new Map<string, number>()
  for (const line of base) if (!ids.has(line)) ids.set(line, ids.size + 1)
  if (ids.size > 0xffff) return null
  // Lines that aren't in `base` match nothing there, so they can share a character.
  const coded = (lines: string[]) => lines.map((line) => String.fromCharCode(ids.get(line) ?? 0)).join('')
  return diff(coded(base), coded(side), { scanLimit: 1000 })
}

type Piece = { kind: 'agreed'; text: string } | { kind: 'clash'; mine: string; theirs: string; at: number }

/** Whether every change replaces lines with as many others. The same length isn't enough: added and removed lines can cancel out. */
const keepsLines = (base: string[], side: string[]) =>
  changesIn(base, side)?.every((c) => c.toA - c.fromA === c.toB - c.fromB) ?? false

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

/** Merges two sides changed from `base`. Changes that overlap or touch are one clash, unless both sides made the same. */
function merged(mine: string[], base: string[], theirs: string[], at: number): Piece[] {
  const [ours, others] = [changesIn(base, mine), changesIn(base, theirs)]
  if (!ours || !others) return [{ kind: 'clash', mine: mine.join(''), theirs: theirs.join(''), at }]
  const pieces: Piece[] = []
  const agree = (lines: string[]) => pieces.push({ kind: 'agreed', text: lines.join('') })
  // How far each version is done, and the next change of each side.
  let [m, o, t] = [0, 0, 0]
  let [i, j] = [0, 0]
  while (i < ours.length || j < others.length) {
    const from = Math.min(ours[i]?.fromA ?? Infinity, others[j]?.fromA ?? Infinity)
    agree(base.slice(o, from))
    m += from - o
    t += from - o
    let to = from
    const [firstOurs, firstOthers] = [i, j]
    // How many lines longer each side is than `base` here.
    let [mineGrowth, theirsGrowth] = [0, 0]
    for (;;) {
      if (i < ours.length && ours[i].fromA <= to) {
        const change = ours[i++]
        mineGrowth += change.toB - change.fromB - (change.toA - change.fromA)
        to = Math.max(to, change.toA)
      } else if (j < others.length && others[j].fromA <= to) {
        const change = others[j++]
        theirsGrowth += change.toB - change.fromB - (change.toA - change.fromA)
        to = Math.max(to, change.toA)
      } else break
    }
    const [mineTo, theirsTo] = [m + to - from + mineGrowth, t + to - from + theirsGrowth]
    const [a, b] = [mine.slice(m, mineTo), theirs.slice(t, theirsTo)]
    if (i === firstOurs) agree(b)
    else if (j === firstOthers || a.join('') === b.join('')) agree(a)
    else pieces.push(...narrowed(a, base.slice(from, to), b, at + m))
    ;[m, o, t] = [mineTo, to, theirsTo]
  }
  agree(base.slice(o))
  return pieces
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
  return merged(linesOf(mine), linesOf(base), linesOf(theirs), 0)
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
