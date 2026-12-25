/**
 * Scores how well `query` matches `text` as a subsequence, ignoring case;
 * null if it doesn't. Higher is better: runs of consecutive letters and
 * matches at the start of a word or path segment count for more.
 */
function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  let score = 0
  let from = 0
  let previous = -2
  for (const ch of q) {
    const at = t.indexOf(ch, from)
    if (at === -1) return null
    score += 1
    if (at === previous + 1) score += 3
    if (at === 0 || '/-_. '.includes(t[at - 1])) score += 2
    previous = at
    from = at + 1
  }
  // Prefer matches in the file name over ones spread through folders, and shorter paths.
  if (t.lastIndexOf('/') < t.indexOf(q[0] ?? '', 0)) score += 1
  return score - text.length / 1000
}

/** `fuzzyScore` for the words of `query` in any order; in the order they were typed counts for more. */
function wordsScore(query: string, words: string[], text: string): number | null {
  const inOrder = fuzzyScore(query, text)
  if (words.length === 1) return inOrder
  let total = 0
  for (const word of words) {
    const score = fuzzyScore(word, text)
    if (score === null) return inOrder
    total += score
  }
  return Math.max(total, inOrder ?? 0)
}

/** The items matching every word of `query`, best first; all of them, as they are, when it is empty. */
export function fuzzyFilter<T>(items: T[], query: string, text: (item: T) => string): T[] {
  const trimmed = query.trim()
  if (!trimmed) return items
  const words = trimmed.split(/\s+/)
  return items
    .map((item) => ({ item, score: wordsScore(trimmed, words, text(item)) }))
    .filter((scored): scored is { item: T; score: number } => scored.score !== null)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item)
}
