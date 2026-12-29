import { type QueryClient, queryOptions } from '@tanstack/react-query'

import type { Words } from './address'
import { json, sessionQuery, sessionUrl } from './api'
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
