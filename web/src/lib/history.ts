import type { Unsettled } from './generated/Unsettled'
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'

import { encodePath } from '@/typst/files'
import type { ChangedLines, LineCount } from './diff-rows'
import { ApiError, commitUrl, filesAtUrl, fileUrlAt, json, main, openCommit, post, request, sessionUrl } from './api'
import type { ChangedFile } from './generated/ChangedFile'
import type { LogAuthor } from './generated/LogAuthor'
import type { LogEntry } from './generated/LogEntry'
import type { LogPage } from './generated/LogPage'
import type { MainView } from './generated/MainView'

export type { LogAuthor, LogEntry }

/** What a listed commit has to be about: any of the files and folders, and by any of the people. */
export type HistoryFilter = { kind: 'file' | 'folder'; path: string } | { kind: 'person'; person: LogAuthor }

export function isSameFilter(a: HistoryFilter, b: HistoryFilter) {
  if (a.kind === 'person' || b.kind === 'person') return a.kind === b.kind && 'person' in a && 'person' in b && a.person.id === b.person.id && (a.person.id !== null || a.person.name === b.person.name)
  return a.kind === b.kind && a.path === b.path
}

/** `q` has words to find in the description, the author's name, the files or the id. */
export const logQuery = (slug: string, filters: HistoryFilter[], q: string) =>
  infiniteQueryOptions({
    queryKey: ['log', slug, filters, q],
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams({ offset: String(pageParam) })
      for (const filter of filters) {
        if (filter.kind !== 'person') query.append(filter.kind === 'file' ? 'path' : 'folder', filter.path)
        else if (filter.person.id !== null) query.append('person', filter.person.id)
        else query.append('author', filter.person.name)
      }
      if (q) query.set('q', q)
      return json<LogPage>(`/api/w/${slug}/log?${query}`)
    },
    initialPageParam: 0,
    getNextPageParam: (page) => page.next,
  })

/** Every file the history can be filtered by, deleted ones too. */
export const logPathsQuery = (slug: string) =>
  queryOptions({ queryKey: ['log-paths', slug], queryFn: () => json<string[]>(`/api/w/${slug}/log/paths`) })

/** Everyone the history can be filtered by. */
export const logPeopleQuery = (slug: string) =>
  queryOptions({ queryKey: ['log-people', slug], queryFn: () => json<LogAuthor[]>(`/api/w/${slug}/log/people`) })

/** One commit or saved copy, for a link to one that isn't on the pages loaded so far. */
export const logEntryQuery = (slug: string, id: string) =>
  queryOptions({
    queryKey: ['log-entry', slug, id],
    queryFn: () => json<LogEntry>(`/api/w/${slug}/log/${encodeURIComponent(id)}`),
    staleTime: Infinity,
  })

/** Every file in the workspace at a commit. */
export const filesAtQuery = (slug: string, commit: string) =>
  queryOptions({
    queryKey: ['files-at', slug, commit],
    queryFn: () => json<MainView>(filesAtUrl(slug, commit)),
    staleTime: Infinity,
  })

export type Content = { kind: 'text'; text: string } | { kind: 'binary'; bytes: ArrayBuffer } | { kind: 'missing' }

async function readContent(url: string): Promise<Content> {
  let bytes: ArrayBuffer
  try {
    bytes = await (await request(url)).arrayBuffer()
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { kind: 'missing' }
    throw e
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    // Like git, which takes a file with a null in it for data.
    return text.includes('\0') ? { kind: 'binary', bytes } : { kind: 'text', text }
  } catch {
    return { kind: 'binary', bytes }
  }
}

/** A file at a commit, which never changes. */
export const contentQuery = (slug: string, commit: string, path: string) =>
  queryOptions({
    queryKey: ['content', slug, commit, path],
    queryFn: () => readContent(fileUrlAt(commitUrl(slug, commit), path)),
    staleTime: Infinity,
  })

/** A session's file: as it is now (`version` is its blob), or before the session changed it (`version` is the session's base commit). */
export const sessionContentQuery = (slug: string, session: string, side: 'files' | 'base', path: string, version: string) =>
  queryOptions({
    queryKey: ['session-content', slug, session, side, path, version],
    queryFn: () => readContent(`${sessionUrl(slug, session)}/${side}/${encodePath(path)}`),
    staleTime: Infinity,
  })

/** A file as it is now. `at` is a `sessionUrl` or a `commitUrl`. */
export const currentContentQuery = (at: string, path: string) =>
  queryOptions({
    queryKey: ['current-content', at, path],
    queryFn: () => readContent(fileUrlAt(at, path)),
  })

/** Read each time a version is opened, and not again while it is: the commit with what the files were then, of the session if there was one. */
export const seenQuery = (slug: string, session: string | undefined, entry: string) =>
  queryOptions({
    // The session isn't in here: one that starts later has edits that weren't there to see.
    queryKey: ['seen', slug, entry],
    queryFn: async () => (session ? (await openCommit(slug, session)).id : (await main(slug)).commit),
    staleTime: Infinity,
    gcTime: 0,
  })

/** It fails if what it would replace isn't as in the commit `seen` any more. Without one it replaces whatever is there. */
type Check = { seen?: string }

/** Answers with the file's name now: it may have been renamed since that version. `into` insists on one, and `of` says which file it is by another commit. `open_commit` has it as restored, unless it already was. */
export const restoreFile = (slug: string, session: string, version: { path: string; into?: string; of?: { commit: string; path: string }; commit: string } & Check) =>
  json<{ path: string; saved: string | null; open_commit?: string }>(`${sessionUrl(slug, session)}/restore`, post(version))

/** Takes back what a commit did to a file, or one `change` of it, and keeps later edits. Fails if those are in the same lines. */
export const undoInFile = (slug: string, session: string, what: { path: string; commit: string; change?: ChangedLines }) =>
  json<{ path: string; changed: boolean; conflict: Unsettled | null }>(`${sessionUrl(slug, session)}/restore`, post({ ...what, undo: true }))

export const restoreWorkspace = (slug: string, session: string, version: { commit: string } & Check) =>
  json<{ files: { path: string; saved: string | null }[] }>(`${sessionUrl(slug, session)}/restore-all`, post(version))

/**
 * The files an entry is about. A conflict settled by taking main's version
 * leaves the file as it was on main, so git doesn't count it as changed.
 */
export function filesOf(entry: LogEntry): ChangedFile[] {
  if (entry.kind === 'saved' || !entry.resolved) return entry.files
  const changed = new Set(entry.files.map((file) => file.path))
  const unchanged = entry.resolved.paths.filter((path) => !changed.has(path))
  return [...unchanged.map((path): ChangedFile => ({ path, kind: 'modified' })), ...entry.files]
}

export const totalLines = (counts: LineCount[]): LineCount => counts.reduce((total, { added, removed }) => ({ added: total.added + added, removed: total.removed + removed }), { added: 0, removed: 0 })

/** Puts the files that `isAbout` picks first, keeping the order otherwise. */
export const aboutFirst = (files: ChangedFile[], isAbout: (file: ChangedFile) => boolean) => [
  ...files.filter(isAbout),
  ...files.filter((file) => !isAbout(file)),
]
