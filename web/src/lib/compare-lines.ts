import { diffArrays } from 'diff'

export type Part = { added: boolean; removed: boolean; value: string[] }

/** What turns `old` into `next`, with removed lines before the ones added in their place, or null if that takes over `timeout` ms. */
export function compareLines(old: string[], next: string[], timeout: number): Part[] | null {
  // A line only one side has can't match anything. Leaving those out first
  // makes comparing mostly rewritten texts quick.
  const [inOld, inNext] = [new Set(old), new Set(next)]
  const found = diffArrays(old.filter((line) => inNext.has(line)), next.filter((line) => inOld.has(line)), { timeout })
  if (!found) return null

  const parts: Part[] = []
  let [i, j] = [0, 0]
  let [oldFrom, nextFrom] = [0, 0]
  const endChange = () => {
    if (oldFrom < i) parts.push({ added: false, removed: true, value: old.slice(oldFrom, i) })
    if (nextFrom < j) parts.push({ added: true, removed: false, value: next.slice(nextFrom, j) })
  }
  const keep = () => {
    const last = parts.at(-1)
    if (oldFrom === i && nextFrom === j && last && !last.added && !last.removed) last.value.push(next[j])
    else {
      endChange()
      parts.push({ added: false, removed: false, value: [next[j]] })
    }
    oldFrom = ++i
    nextFrom = ++j
  }
  for (const { added, removed, value } of found) {
    for (let n = 0; n < value.length; n++) {
      if (!added) while (!inNext.has(old[i])) i++
      if (!removed) while (!inOld.has(next[j])) j++
      if (added) j++
      else if (removed) i++
      else keep()
    }
  }
  i = old.length
  j = next.length
  endChange()
  return parts
}
