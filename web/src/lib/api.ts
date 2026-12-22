import { queryOptions } from '@tanstack/react-query'

export type User = {
  id: string
  name: string
  email: string | null
  avatar_url: string | null
  groups: string[]
}

export type Role = 'view' | 'edit' | 'admin'

export type WorkspaceSummary = { slug: string; name: string; repo: string }

export type EditSession = {
  id: string
  title: string
  base_commit: string
  created_by_name: string | null
  created_at: string
  last_activity_at: string
}

export type Workspace = WorkspaceSummary & {
  default_branch: string
  role: Role
  sessions: EditSession[]
}

export type FileEntry = { path: string; blob: string; size: number }
export type ChangedFile = { path: string; kind: 'added' | 'modified' | 'deleted' }
/** A file changed both in the session and on the default branch; null means deleted or not text. */
export type Conflict = { path: string; mine: string | null; theirs: string | null }
export type SessionView = EditSession & { files: FileEntry[]; changes: ChangedFile[]; conflicts: Conflict[] }

export class ApiError extends Error {
  status: number
  body: { error?: string; conflicts?: string[] } | null

  constructor(status: number, body: ApiError['body'], fallback: string) {
    super(body?.error ?? fallback)
    this.status = status
    this.body = body
  }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, init)
  if (!response.ok) {
    throw new ApiError(response.status, await response.json().catch(() => null), response.statusText)
  }
  return response
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await request(path, init)
  return response.status === 204 || response.status === 201 ? (undefined as T) : response.json()
}

const post = (body: unknown): RequestInit => ({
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
  queryFn: () => json<{ workspaces: WorkspaceSummary[]; can_create: boolean }>('/api/workspaces'),
})

export const createWorkspace = (workspace: WorkspaceSummary) => json<void>('/api/workspaces', post(workspace))

export const workspaceQuery = (slug: string) =>
  queryOptions({
    queryKey: ['workspace', slug],
    queryFn: () => json<Workspace>(`/api/w/${slug}`),
  })

const sessionUrl = (slug: string, session: string) => `/api/w/${slug}/sessions/${session}`

/** Each path segment encoded, slashes kept. */
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export const fileUrl = (slug: string, session: string, path: string) =>
  `${sessionUrl(slug, session)}/files/${encodePath(path)}`

/** The session as it is now, compiled to PDF by the server. */
export const pdfUrl = (slug: string, session: string, main: string) =>
  `${sessionUrl(slug, session)}/pdf?main=${encodeURIComponent(main)}`

export const startSession = (slug: string, title?: string) =>
  json<{ id: string }>(`/api/w/${slug}/sessions`, post({ title }))

export const sessionQuery = (slug: string, session: string) =>
  queryOptions({
    queryKey: ['session', slug, session],
    queryFn: () => json<SessionView>(sessionUrl(slug, session)),
  })

export const discardSession = (slug: string, session: string) =>
  json<void>(sessionUrl(slug, session), { method: 'DELETE' })

export const readFile = (slug: string, session: string, path: string) =>
  request(fileUrl(slug, session, path)).then((r) => r.arrayBuffer())

export const writeFile = (slug: string, session: string, path: string, content: BodyInit) =>
  json<void>(fileUrl(slug, session, path), { method: 'PUT', body: content })

export const deleteFile = (slug: string, session: string, path: string) =>
  json<void>(fileUrl(slug, session, path), { method: 'DELETE' })

export const renamePath = (slug: string, session: string, from: string, to: string) =>
  json<void>(`${sessionUrl(slug, session)}/rename`, post({ from, to }))

export const commitSession = (slug: string, session: string, message: string) =>
  json<{ commit: string | null }>(`${sessionUrl(slug, session)}/commit`, post({ message }))

export const resolveConflict = (slug: string, session: string, path: string, keep: 'mine' | 'theirs') =>
  json<void>(`${sessionUrl(slug, session)}/resolve`, post({ path, keep }))

export type HistoryEntry = { commit: string; author: string; time: number; summary: string }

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
        const bytes = await request(`/api/w/${slug}/history/${commit}/files/${encodePath(path)}`).then((r) => r.arrayBuffer())
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        return null
      }
    },
    // A commit never changes.
    staleTime: Infinity,
  })

export type SearchHit = { path: string; line: number; text: string }

export const searchQuery = (slug: string, session: string, q: string) =>
  queryOptions({
    queryKey: ['search', slug, session, q],
    queryFn: () => json<SearchHit[]>(`${sessionUrl(slug, session)}/search?q=${encodeURIComponent(q)}`),
    enabled: q.trim().length > 1,
  })

/** Line and column counted from 1. */
export type SourcePlace = { path: string; line: number; column: number }
/** Page counted from 1; x and y in points from its top left. */
export type PagePlace = { page: number; x: number; y: number }

/** The source behind a spot in the preview, or null (a package, a gap, a document with errors). */
export const jumpToSource = (slug: string, session: string, main: string, place: PagePlace) =>
  json<SourcePlace | null>(`${sessionUrl(slug, session)}/jump/source`, post({ main, ...place })).catch(() => null)

/** Where a spot in the source lands on the pages, or null. */
export const jumpToPage = (slug: string, session: string, main: string, place: SourcePlace) =>
  json<PagePlace | null>(`${sessionUrl(slug, session)}/jump/page`, post({ main, ...place })).catch(() => null)
