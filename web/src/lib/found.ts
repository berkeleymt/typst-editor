import { type QueryClient, queryOptions } from '@tanstack/react-query'

import type { Words } from './address'
import { fileUrlAt, json, request, sessionUrl } from './api'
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
  /** What to put in place of every match, once all of them are shown. A new list doesn't have it. */
  replacing?: string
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

/** The text of a file, decoded as the server's `readable` in `search.rs` does; null if it isn't text. */
function readable(data: ArrayBuffer): string | null {
  const decode = (encoding: string) => {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(data)
    } catch {
      return null
    }
  }
  const bytes = new Uint8Array(data)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode('utf-16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode('utf-16be')
  if (bytes.includes(0) || new TextDecoder('latin1').decode(bytes.subarray(0, 5)) === '%PDF-') return null
  const isControl = (byte: number) => (byte < 32 && ![9, 10, 12, 13].includes(byte)) || byte === 127
  return decode('utf-8') ?? (bytes.some(isControl) ? null : decode('windows-1252'))
}

/** A file at `at` that is only read, in any encoding that the search knows; null if it isn't text. */
export const foundTextQuery = (at: string, id: FrozenText['id']) =>
  queryOptions({
    queryKey: ['found-text', at, id],
    queryFn: async (): Promise<FrozenText | null> => {
      const text = readable(await (await request(fileUrlAt(at, id.path))).arrayBuffer())
      // The editor has no carriage returns.
      return text === null ? null : { id, text: text.replace(/\r\n?/g, '\n') }
    },
    staleTime: Infinity,
  })

/** Makes the lists of a session again: something replaced its files. */
export const findAgain = (client: QueryClient, slug: string, session: string) => client.invalidateQueries({ queryKey: [KEY, sessionUrl(slug, session)] })

/** Makes one of its lists again, for someone who searches for the same words again. */
export const searchAgain = (client: QueryClient, slug: string, session: string, { words, matchCase, wholeWord }: Words) =>
  client.invalidateQueries({ queryKey: [KEY, sessionUrl(slug, session)], predicate: ({ queryKey: [, , , ...of] }) => of[0] === words && of[1] === matchCase && of[2] === wholeWord })

/** Its files have new names. */
export const moveFound = (client: QueryClient, slug: string, session: string, now: (path: string) => string) =>
  client.setQueriesData<Found>({ queryKey: [KEY, sessionUrl(slug, session)] }, (old) => {
    if (!old || old.files.every(({ path }) => now(path) === path)) return old
    const arrived = new Set(old.files.flatMap(({ path }) => (now(path) === path ? [] : now(path))))
    // A file that moves to where another one was takes over from it.
    return { ...old, files: old.files.filter(({ path }) => now(path) !== path || !arrived.has(path)).map((file) => ({ ...file, path: now(file.path) })) }
  })
