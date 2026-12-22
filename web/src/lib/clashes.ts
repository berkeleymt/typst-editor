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
 * Gives each clash a key made from its texts and where it is in this session's
 * version, so that a choice survives a change to another part of the default
 * branch's version. Choices are dropped when this session's version changes,
 * as lines may have moved and they could end up on the wrong clash.
 */
export const withKeys = (parts: Cut[], mineVersion: string | null): Part[] =>
  parts.map((part) => {
    if (part.kind === 'agreed') return part
    const { at, ...clash } = part
    return { ...clash, key: JSON.stringify([mineVersion, at, clash.mine, clash.theirs]) }
  })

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
