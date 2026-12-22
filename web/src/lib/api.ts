import type { Conflict } from './generated/Conflict'
import { queryOptions } from '@tanstack/react-query'

// The server's JSON, as types generated from the Rust ones by `cargo test`.
export type { ChangedFile } from './generated/ChangedFile'
export type { Conflict } from './generated/Conflict'
export type { EditSession } from './generated/EditSession'
export type { HistoryEntry } from './generated/HistoryEntry'
export type { MainView } from './generated/MainView'
export type { PagePlace } from './generated/PagePlace'
export type { Role } from './generated/Role'
export type { SearchHit } from './generated/SearchHit'
export type { SessionView } from './generated/SessionView'
export type { SourcePlace } from './generated/SourcePlace'
export type { TreeEntry as FileEntry } from './generated/TreeEntry'
export type { User } from './generated/User'
export type { WorkspaceSummary } from './generated/WorkspaceSummary'
export type { WorkspaceView as Workspace } from './generated/WorkspaceView'

import type { DraftedDescription } from './generated/DraftedDescription'
import type { FileEditor } from './generated/FileEditor'
import type { HistoryEntry } from './generated/HistoryEntry'
import type { MainView } from './generated/MainView'
import type { PagePlace } from './generated/PagePlace'
import type { SearchHit } from './generated/SearchHit'
import type { SessionView } from './generated/SessionView'
import type { SourcePlace } from './generated/SourcePlace'
import type { User } from './generated/User'
import type { WorkspaceList } from './generated/WorkspaceList'
import type { WorkspaceSummary } from './generated/WorkspaceSummary'
import type { WorkspaceView as Workspace } from './generated/WorkspaceView'

export class ApiError extends Error {
  status: number
  body: {
    error?: string
    conflicts?: string[]
    /** Why a restore was refused: others edited the file, or these files. */
    edited_by?: FileEditor[]
    /** With `edited_by`: what the file is called now. */
    path?: string
    edited?: { path: string; edited_by: FileEditor[] }[]
  } | null

  constructor(status: number, body: ApiError['body'], fallback: string) {
    super(body?.error ?? fallback)
    this.status = status
    this.body = body
  }
}

export async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, init)
  if (!response.ok) {
    throw new ApiError(response.status, await response.json().catch(() => null), response.statusText)
  }
  return response
}

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await request(path, init)
  return response.status === 204 || response.status === 201 ? (undefined as T) : response.json()
}

export const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** The signed-in person, or null when signed out. */
export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: () =>
    json<User>('/api/me').catch((e) => {
      if (e instanceof ApiError && e.status === 401) return null
      throw e
    }),
  staleTime: 60_000,
})

export const logout = () => json<void>('/auth/logout', { method: 'POST' })

export const workspacesQuery = queryOptions({
  queryKey: ['workspaces'],
  queryFn: () => json<WorkspaceList>('/api/workspaces'),
})

export const createWorkspace = (workspace: WorkspaceSummary) => json<void>('/api/workspaces', post(workspace))

export const workspaceQuery = (slug: string) =>
  queryOptions({
    queryKey: ['workspace', slug],
    queryFn: () => json<Workspace>(`/api/w/${slug}`),
  })

/** Only a workspace's admins may. */
export const changeWorkspaceSettings = (slug: string, settings: { draft_descriptions: boolean }) =>
  json<void>(`/api/w/${slug}`, { ...post(settings), method: 'PATCH' })

/*
 * A session and a commit answer the same reading calls. What takes `at` works
 * on either: pass `sessionUrl` or `commitUrl`.
 */
export const commitUrl = (slug: string, commit: string) => `/api/w/${slug}/history/${commit}`
export const sessionUrl = (slug: string, session: string) => `/api/w/${slug}/sessions/${session}`

/** Each path segment encoded, slashes kept. */
export const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** Where the preview reads a session's files from. */
export const filesUrl = (slug: string, session: string) => `${sessionUrl(slug, session)}/files`

/** Where the preview reads the files of a commit from. */
export const filesAtUrl = (slug: string, commit: string) => `${commitUrl(slug, commit)}/files`

export const fileUrl = (slug: string, session: string, path: string) => `${filesUrl(slug, session)}/${encodePath(path)}`

export const fileUrlAt = (at: string, path: string) => `${at}/files/${encodePath(path)}`

/** Compiled to PDF by the server, with today's date as it is here. */
export const pdfUrl = (at: string, main: string) => `${at}/pdf?main=${encodeURIComponent(main)}&utc_offset=${-new Date().getTimezoneOffset()}`

/** The default branch as it is now. */
export const mainQuery = (slug: string) =>
  queryOptions({
    queryKey: ['main', slug],
    queryFn: () => json<MainView>(`/api/w/${slug}/main`),
    // Pushes from elsewhere show up while reading.
    refetchInterval: 30_000,
  })

export const startSession = (slug: string, title?: string) =>
  json<{ id: string }>(`/api/w/${slug}/sessions`, post({ title }))

export const sessionQuery = (slug: string, session: string) =>
  queryOptions({
    queryKey: ['session', slug, session],
    queryFn: () => json<SessionView>(sessionUrl(slug, session)),
  })

/** Puts one file back to what the default branch has. */
export const discardFile = (slug: string, session: string, path: string) =>
  json<unknown>(`${sessionUrl(slug, session)}/discard`, post({ path }))

export const readFile = (slug: string, session: string, path: string) =>
  request(fileUrl(slug, session, path)).then((r) => r.arrayBuffer())

export const writeFile = (slug: string, session: string, path: string, content: BodyInit) =>
  json<void>(fileUrl(slug, session, path), { method: 'PUT', body: content })

export const deleteFile = (slug: string, session: string, path: string) =>
  json<void>(fileUrl(slug, session, path), { method: 'DELETE' })

export const renamePath = (slug: string, session: string, from: string, to: string) =>
  json<void>(`${sessionUrl(slug, session)}/rename`, post({ from, to }))

/** A description of a commit of `paths`, drafted by a model; null if there is none. */
export const draftDescription = (slug: string, session: string, paths: string[], signal?: AbortSignal) =>
  json<DraftedDescription>(`${sessionUrl(slug, session)}/draft`, { ...post({ paths }), signal })

export const commitSession = (slug: string, session: string, message: string, paths: string[]) =>
  json<{ commit: string | null }>(`${sessionUrl(slug, session)}/commit`, post({ message, paths }))

/** Settles a conflict as it was shown: a 409 means that either side has changed since. */
export const resolveConflict = (slug: string, session: string, conflict: Conflict, choice: { keep: 'mine' | 'theirs' } | { text: string }) => {
  const { path, folder, mine_version, theirs_version } = conflict
  // A folder has no version.
  const seen = folder === 'theirs' ? { mine_version } : { mine_version, theirs_version }
  return json<void>(`${sessionUrl(slug, session)}/resolve`, post({ path, ...choice, ...seen }))
}


export const historyQuery = (slug: string, path: string) =>
  queryOptions({
    queryKey: ['history', slug, path],
    queryFn: () => json<HistoryEntry[]>(`/api/w/${slug}/history?path=${encodeURIComponent(path)}`),
  })

/** The file's text at a commit, or null if it didn't exist then or isn't text. */
export const fileAtQuery = (slug: string, commit: string, path: string) =>
  queryOptions({
    queryKey: ['file-at', slug, commit, path],
    queryFn: async () => {
      try {
        const bytes = await request(`${filesAtUrl(slug, commit)}/${encodePath(path)}`).then((r) => r.arrayBuffer())
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        return null
      }
    },
    // A commit never changes.
    staleTime: Infinity,
  })


/** A session's file before the session changed it; empty if the session added it. `base` is the session's base commit. */
export const baseFileQuery = (slug: string, session: string, base: string, path: string) =>
  queryOptions({
    queryKey: ['base-file', slug, session, base, path],
    queryFn: async () => {
      try {
        const bytes = await request(`${sessionUrl(slug, session)}/base/${encodePath(path)}`).then((r) => r.arrayBuffer())
        // The editor's text keeps a byte order mark too.
        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return ''
        throw e
      }
    },
    staleTime: Infinity,
  })

export const searchQuery = (at: string, q: string) =>
  queryOptions({
    queryKey: ['search', at, q],
    queryFn: () => json<SearchHit[]>(`${at}/search?q=${encodeURIComponent(q)}`),
    enabled: q.trim().length > 1,
  })


/** The source behind a spot in the preview, or null (a package, a gap, a document with errors). */
export const jumpToSource = (at: string, main: string, place: PagePlace) =>
  json<SourcePlace | null>(`${at}/jump/source`, post({ main, ...place })).catch(() => null)

/** The same, in the files of a commit. */
export const jumpToSourceAt = (slug: string, commit: string, main: string, place: PagePlace) =>
  json<SourcePlace | null>(`/api/w/${slug}/history/${commit}/jump/source`, post({ main, ...place })).catch(() => null)

/** Has the server compile the document now, so that the first jump doesn't wait for it. */
export const prepareJumps = (at: string, main: string) => json(`${at}/jump/prepare`, post({ main })).catch(() => null)

/** Where a spot in the source lands on the pages, or null. */
export const jumpToPage = (at: string, main: string, place: SourcePlace) =>
  json<PagePlace | null>(`${at}/jump/page`, post({ main, ...place })).catch(() => null)
