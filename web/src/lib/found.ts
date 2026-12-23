import { type QueryClient, queryOptions } from '@tanstack/react-query'

import type { Words } from './address'
import { json, sessionUrl } from './api'
import type { LiveText, FrozenText } from './diff-buffer'
import type { Shown } from './excerpts'
import type { FileMatches } from './generated/FileMatches'
import type { SessionSocket } from './live'

type Part<T extends LiveText | FrozenText> = Pick<Shown<T>, 'id' | 'excerpts'>

/** A file in a list of results. */
export type FoundFile = {
  path: string
  /** How many matches it had. */
  matches: number
  /** What is shown of it, once it was opened: the first `count` matches, and whatever else was asked for. */
  shown?: { count: number; part: Part<LiveText> | Part<FrozenText> }
}

/** What a search found when it was made. It stays that way while the files are edited, until it is made again. */
export type Found = {
  files: FoundFile[]
  /** How many matches are shown. */
  limit: number
}

/** How many more matches are shown at a time. */
export const MORE_MATCHES = 200

const KEY = 'found'

/** The files at `at`, a `sessionUrl` or a `commitUrl`, that have the words. After a commit, `base` is another one, and so is the list. */
export const foundQuery = (at: string, base: string, { words, matchCase, wholeWord }: Words, socket: SessionSocket | null) =>
  queryOptions({
    queryKey: [KEY, at, base, words, matchCase, wholeWord],
    queryFn: async (): Promise<Found> => {
      await socket?.allArrived()
      const search = new URLSearchParams({ q: words, case: String(matchCase), word: String(wholeWord) })
      return { files: await json<FileMatches[]>(`${at}/matches?${search}`), limit: MORE_MATCHES }
    },
    staleTime: Infinity,
    gcTime: Infinity,
    // Places in shared texts are only the same if they are the same objects.
    structuralSharing: false,
  })

/** Makes the lists of a session again: something replaced its files. */
export const findAgain = (client: QueryClient, slug: string, session: string) => client.invalidateQueries({ queryKey: [KEY, sessionUrl(slug, session)] })

/** Makes one of its lists again, for someone who searches for the same words again. */
export const searchAgain = (client: QueryClient, slug: string, session: string, words: string) =>
  client.invalidateQueries({ queryKey: [KEY, sessionUrl(slug, session)], predicate: ({ queryKey }) => queryKey[3] === words })

/** Its files have new names. */
export const moveFound = (client: QueryClient, slug: string, session: string, now: (path: string) => string) =>
  client.setQueriesData<Found>({ queryKey: [KEY, sessionUrl(slug, session)] }, (old) => {
    if (!old || old.files.every(({ path }) => now(path) === path)) return old
    const arrived = new Set(old.files.flatMap(({ path }) => (now(path) === path ? [] : now(path))))
    // A file that moves to where another one was takes over from it.
    return { ...old, files: old.files.filter(({ path }) => now(path) !== path || !arrived.has(path)).map((file) => ({ ...file, path: now(file.path) })) }
  })
