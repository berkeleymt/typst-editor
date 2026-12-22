import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'

import { ApiError, encodePath, filesAtUrl, json, request } from './api'
import type { ChangedFile } from './generated/ChangedFile'
import type { LogAuthor } from './generated/LogAuthor'
import type { LogEntry } from './generated/LogEntry'
import type { LogPage } from './generated/LogPage'

export type { LogAuthor, LogEntry }

/** Which part of the workspace's history to list; everything given has to match. */
export type HistoryFilter = {
  path?: string
  folder?: string
  /** A person's id. */
  person?: string
  /** The name of someone who only commits from outside, and has no id. */
  author?: string
}

export const logQuery = (slug: string, filter: HistoryFilter) =>
  infiniteQueryOptions({
    queryKey: ['log', slug, filter],
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams({ offset: String(pageParam) })
      for (const [name, value] of Object.entries(filter)) if (value) query.set(name, value)
      return json<LogPage>(`/api/w/${slug}/log?${query}`)
    },
    initialPageParam: 0,
    getNextPageParam: (page) => page.next,
  })

/** One commit or saved copy, for a link to one that isn't on the pages loaded so far. */
export const logEntryQuery = (slug: string, id: string) =>
  queryOptions({
    queryKey: ['log-entry', slug, id],
    queryFn: () => json<LogEntry>(`/api/w/${slug}/log/${encodeURIComponent(id)}`),
    staleTime: Infinity,
  })

export const logPeopleQuery = (slug: string) =>
  queryOptions({
    queryKey: ['log-people', slug],
    queryFn: () => json<LogAuthor[]>(`/api/w/${slug}/log/people`),
  })

/** Every file that has been in the workspace, deleted ones too. */
export const logPathsQuery = (slug: string) =>
  queryOptions({
    queryKey: ['log-paths', slug],
    queryFn: () => json<string[]>(`/api/w/${slug}/log/paths`),
  })

/** Where a version of a file is kept. Neither kind ever changes. */
export type Source = { commit: string } | { saved: string }

export type Content = { kind: 'text'; text: string } | { kind: 'binary' } | { kind: 'missing' }

export const contentQuery = (slug: string, source: Source, path: string) =>
  queryOptions({
    queryKey: ['content', slug, source, path],
    queryFn: async (): Promise<Content> => {
      const url = 'saved' in source ? `/api/w/${slug}/saved/${source.saved}` : `${filesAtUrl(slug, source.commit)}/${encodePath(path)}`
      let bytes: ArrayBuffer
      try {
        bytes = await (await request(url)).arrayBuffer()
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return { kind: 'missing' }
        throw e
      }
      try {
        return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      } catch {
        return { kind: 'binary' }
      }
    },
    staleTime: Infinity,
  })

/** Puts the files that `isAbout` picks first, keeping the order otherwise. */
export const aboutFirst = (files: ChangedFile[], isAbout: (file: ChangedFile) => boolean) => [
  ...files.filter(isAbout),
  ...files.filter((file) => !isAbout(file)),
]
