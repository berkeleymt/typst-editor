import type { Part as Cut } from './generated/Part.ts'

export type Pick = 'mine' | 'theirs' | 'both'
/** A piece of a file changed in two places: text there is no doubt about, or two versions of the same lines. */
export type Part = { kind: 'agreed'; text: string } | { kind: 'clash'; key: string; mine: string; theirs: string }
export type Clash = Extract<Part, { kind: 'clash' }>
/** What someone decided about a clash. The texts are as shown in an editor: no final newline. */
export type Choice = { mine?: string; theirs?: string; pick?: Pick }
/** By the clash's key. */
export type Choices = Record<string, Choice>

/**
 * Gives each clash a key made from its texts, so that a choice survives changes
 * to the rest of the file, which can move it to other lines. Clashes with the
 * same texts can't be told apart that way: theirs also has where they are in
 * this session's version, and choices for them are dropped when that changes.
 */
export function withKeys(parts: Cut[], mineVersion: string | null): Part[] {
  const isSame = (a: Cut, b: Cut) => a.kind === 'clash' && b.kind === 'clash' && a.mine === b.mine && a.theirs === b.theirs
  return parts.map((part) => {
    if (part.kind === 'agreed') return part
    const { at, ...clash } = part
    const texts = [clash.mine, clash.theirs]
    const isOnly = parts.filter((other) => isSame(part, other)).length === 1
    return { ...clash, key: JSON.stringify(isOnly ? texts : [...texts, mineVersion, at]) }
  })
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
