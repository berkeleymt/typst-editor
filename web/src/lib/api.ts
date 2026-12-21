import { queryOptions } from '@tanstack/react-query'

export type User = {
  id: string
  name: string
  email: string | null
  avatar_url: string | null
  groups: string[]
}

export class ApiError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, body?.error ?? response.statusText)
  }
  return response.status === 204 ? (undefined as T) : response.json()
}

/** The signed-in person, or null when signed out. */
export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: () =>
    api<User>('/api/me').catch((e) => {
      if (e instanceof ApiError && e.status === 401) return null
      throw e
    }),
  staleTime: 60_000,
})

export const logout = () => api<void>('/auth/logout', { method: 'POST' })
