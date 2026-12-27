import { type QueryClient, queryOptions } from '@tanstack/react-query'

import type { Words } from './address'
import { fileUrlAt, json, request, sessionQuery, sessionUrl } from './api'
import type { LiveText, FrozenText } from './diff-buffer'
import type { Shown } from './excerpts'
import { type FileRef, idAt, isSameFile, type Locate } from './file-ids'
import type { FileMatches } from './generated/FileMatches'

type Part<T extends LiveText | FrozenText> = Pick<Shown<T>, 'id' | 'excerpts'>

/** A file in a list of results. */
export type FoundFile = FileRef & {
  /** What it was called when it was found, which tells it from the others in the list. */
  key: string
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

/** The files at `at`, a `sessionUrl` or a `commitUrl`, that have the words. After a commit, `base` is another one, and so is the list. `session` is the one that `at` is. */
export const foundQuery = (at: string, base: string, session: { slug: string; id: string } | null, { words, matchCase, wholeWord }: Words) =>
  queryOptions({
    queryKey: [KEY, at, words, matchCase, wholeWord, base],
    queryFn: async ({ client }): Promise<Found> => {
      const search = new URLSearchParams({ q: words, case: String(matchCase), word: String(wholeWord) })
      const files = await json<FileMatches[]>(`${at}/matches?${search}`)
      const view = session && (await client.ensureQueryData(sessionQuery(session.slug, session.id)))
      return { files: files.map((file) => ({ ...file, key: file.path, id: view ? idAt(view, file.path) : undefined })), limit: MORE_MATCHES }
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
  client.invalidateQueries({ queryKey: [KEY, sessionUrl(slug, session), words, matchCase, wholeWord] })

/** The files with the names they have now. One that is gone isn't listed beside another that has its name. */
export function locateFound(files: FoundFile[], locate: Locate): FoundFile[] {
  const located = files.map(locate)
  return located.filter((file, i) => file.id === files[i].id || !located.some((other) => other !== file && isSameFile(other, file)))
}

/** The same list with another version of one of its files. */
export const withFound = (found: Found, key: string, change: (old: FoundFile) => FoundFile | null): Found => ({
  ...found,
  files: found.files.flatMap((old) => (old.key === key ? (change(old) ?? []) : old)),
})
