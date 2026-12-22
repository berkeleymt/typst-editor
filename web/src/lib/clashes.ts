import { diffLines } from 'diff'
import { diff3Merge } from 'node-diff3'

export type Pick = 'mine' | 'theirs' | 'both'
/** A piece of a file changed in two places: text there is no doubt about, or two versions of the same lines. */
export type Part = { kind: 'agreed'; text: string } | { kind: 'clash'; key: string; mine: string; theirs: string }
export type Clash = Extract<Part, { kind: 'clash' }>
/** What someone decided about a clash. The texts are as shown in an editor: no final newline. */
export type Choice = { mine?: string; theirs?: string; pick?: Pick }
/** By the clash's key. */
export type Choices = Record<string, Choice>

const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/** Cuts a file into what merges by itself and what clashes. Without `base`, every difference is a clash. */
export function partsOf(base: string | null, mine: string, theirs: string): Part[] {
  const seen = new Map<string, number>()
  // Made from the texts, so that a choice survives a change to another part of the file.
  const clash = (mine: string, theirs: string): Clash => {
    const both = JSON.stringify([mine, theirs])
    const count = seen.get(both) ?? 0
    seen.set(both, count + 1)
    return { kind: 'clash', key: `${count}${both}`, mine, theirs }
  }
  if (base !== null) {
    return diff3Merge(linesOf(mine), linesOf(base), linesOf(theirs)).map(({ ok, conflict }) =>
      conflict ? clash(conflict.a.join(''), conflict.b.join('')) : { kind: 'agreed', text: (ok ?? []).join('') },
    )
  }
  const parts: Part[] = []
  const changes = diffLines(mine, theirs)
  for (let i = 0; i < changes.length; i++) {
    const { removed, added, value } = changes[i]
    if (removed && changes[i + 1]?.added) parts.push(clash(value, changes[++i].value))
    else if (removed) parts.push(clash(value, ''))
    else if (added) parts.push(clash('', value))
    else parts.push({ kind: 'agreed', text: value })
  }
  return parts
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
