import type { Words } from './address'
import type { FrozenRange } from './excerpts'

const isWord = (character: string | undefined) => !!character && /[\p{Alphabetic}\p{N}_]/u.test(character)
const lastOf = (text: string) => [...text.slice(-2)].at(-1)
const firstOf = (text: string) => [...text.slice(0, 2)][0]

/** Each letter by itself, with one sigma: one that ends a word is written `ς`. */
const lower = (text: string) => text.toLowerCase().replaceAll('ς', 'σ')

/** Where the words are in a text, one match after another. The same as the server's `Words` in `search.rs`, which says which files have any. */
export function matchesIn(text: string, { words, matchCase, wholeWord }: Words): FrozenRange[] {
  const look = matchCase ? words : lower(words)
  if (!look) return []
  const source = matchCase ? text : lower(text)
  // `İ` becomes longer.
  const places = source.length === text.length ? null : placesIn(text)
  const inText = (at: number) => (places ? places[at] : at)
  const joins = (a: string | undefined, b: string | undefined) => isWord(a) && isWord(b)
  const isWhole = (at: number, end: number) => !joins(lastOf(source.slice(Math.max(at - 2, 0), at)), firstOf(look)) && !joins(lastOf(look), firstOf(source.slice(end, end + 2)))
  const matches: FrozenRange[] = []
  let at = source.indexOf(look)
  while (at >= 0) {
    const end = at + look.length
    const isMatch = !wholeWord || isWhole(at, end)
    if (isMatch) matches.push({ from: inText(at), to: inText(end - 1) + 1 })
    // What is no whole word can have one that starts inside it.
    at = source.indexOf(look, isMatch ? end : at + 1)
  }
  return matches
}

/** Which character of the text each one of its lower case comes from. */
const placesIn = (text: string) => Array.from({ length: text.length }, (_, i) => Array.from(lower(text[i]), () => i)).flat()
