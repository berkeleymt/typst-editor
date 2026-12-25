import type { LogEntry } from '@/lib/history'

/** One row of the commit graph. Lanes count from 0, the default branch's. */
export type GraphRow = {
  lane: number
  /** The lanes with a line from the top of the row, and with one to the bottom of it. */
  above: number[]
  below: number[]
  /** The lanes that end at this row's commit, coming from other ones. */
  joining: number[]
  /** The first lane without a line below, where a saved text goes. */
  free: number
}

/**
 * Lays out entries listed newest first. `working` is the commit the uncommitted
 * edits are made on, if they have a row above these: `start` is that row's lane.
 */
export function layOut(entries: LogEntry[], working: string | undefined, hasMore: boolean) {
  const commits = entries.filter((entry) => entry.kind === 'commit')
  const isKnown = commits.some(({ id }) => id === working)
  const start = isKnown && working !== commits.find(({ aside }) => !aside)?.id ? 1 : 0
  // The commit each lane leads to.
  const lanes: (string | undefined)[] = [undefined]
  if (isKnown) lanes[start] = working

  const taken = () => lanes.flatMap((id, lane) => (id ? [lane] : []))
  /** The first one beside the default branch's that leads nowhere, as all of those after the last do. */
  const free = () => {
    let lane = 1
    while (lanes[lane]) lane++
    return lane
  }

  const rows = entries.map((entry, i): GraphRow => {
    const above = taken()
    const isLast = i === entries.length - 1 && !hasMore
    if (entry.kind === 'saved') {
      const lane = free()
      return { lane, above, below: isLast ? [] : above, joining: [], free: lane }
    }
    const waiting = above.filter((lane) => lanes[lane] === entry.id)
    const lane = entry.aside ? (waiting.find((at) => at > 0) ?? free()) : 0
    const joining = waiting.filter((at) => at !== lane)
    for (const at of joining) lanes[at] = undefined
    lanes[lane] = entry.joins ?? entry.parent ?? undefined
    return { lane, above: above.filter((at) => !joining.includes(at)), below: isLast ? [] : taken(), joining, free: free() }
  })
  return { rows, start, hasLine: isKnown }
}
