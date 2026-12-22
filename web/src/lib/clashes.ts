import type { Part as Cut } from './generated/Part.ts'

export type Pick = 'mine' | 'theirs' | 'both'
/** A piece of a file changed in two places: text there is no doubt about, or two versions of the same lines. */
export type Part = Extract<Cut, { kind: 'agreed' }> | Clash
type CutClash = Extract<Cut, { kind: 'clash' }>
export type Clash = CutClash & { key: string }
type Versions = { mine_version: string | null; theirs_version: string | null }
export type Keyed = Versions & { parts: Part[] }
/** What someone decided about a clash. The texts are as shown in an editor: no final newline. */
export type Choice = { mine?: string; theirs?: string; pick?: Pick }
/** By the clash's key. */
export type Choices = Record<string, Choice>

let made = 0

/**
 * Gives each clash a key to keep choices by. A clash keeps its key from
 * `before` when its texts are the same and so is its place in a version that
 * didn't change. When both versions changed, nothing says whether it is the
 * same clash or another with its texts, so every key is new.
 */
export function withKeys({ parts, mine_version, theirs_version }: Versions & { parts: Cut[] }, before?: Keyed): Keyed {
  const side = before?.mine_version === mine_version ? 'at' : before?.theirs_version === theirs_version ? 'theirs_at' : null
  const placeOf = (clash: CutClash) => JSON.stringify([side && clash[side], clash.mine, clash.theirs])
  const places = (parts: Cut[]) => parts.flatMap((part) => (part.kind === 'clash' ? [placeOf(part)] : []))
  // Where one side has no lines, two clashes can be in one place.
  const only = (places: string[]) => new Set(places.filter((place) => places.indexOf(place) === places.lastIndexOf(place)))
  const [then, now] = side && before ? [only(places(before.parts)), only(places(parts))] : []
  const oldKeys = new Map(before?.parts.flatMap((part) => (part.kind === 'clash' && then?.has(placeOf(part)) ? [[placeOf(part), part.key]] : [])))
  const keyOf = (clash: CutClash) => (now?.has(placeOf(clash)) && oldKeys.get(placeOf(clash))) || `${++made}`
  return { mine_version, theirs_version, parts: parts.map((part) => (part.kind === 'clash' ? { ...part, key: keyOf(part) } : part)) }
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
