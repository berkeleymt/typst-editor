import { queryOptions } from '@tanstack/react-query'

import { encodePath } from '@/typst/files'
import { ApiError, commitUrl, request, sessionUrl } from './api'

/**
 * What is in a file at `at`, a `sessionUrl` or a `commitUrl`; null if there is none. With a `version`
 * it never changes. Each view says in its `select` how it reads the bytes: `utf8Of` and the others below.
 */
export const fileQuery = (at: string, side: 'files' | 'base', path: string, version?: string) =>
  queryOptions({
    queryKey: ['file', at, side, path, version],
    queryFn: async (): Promise<ArrayBuffer | null> => {
      try {
        return await (await request(`${at}/${side}/${encodePath(path)}`)).arrayBuffer()
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null
        throw e
      }
    },
    staleTime: version === undefined ? 0 : Infinity,
  })

/** A file at a commit. */
export const committedFileQuery = (slug: string, commit: string, path: string) => fileQuery(commitUrl(slug, commit), 'files', path, commit)

/** A session's file: as it is now (`version` is its blob), or before the session changed it (`version` is the session's base commit). */
export const sessionFileQuery = (slug: string, session: string, side: 'files' | 'base', path: string, version: string) =>
  fileQuery(sessionUrl(slug, session), side, path, version)

function decode(bytes: ArrayBuffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The text of a file in UTF-8, the only encoding that can be edited; null if it isn't that, or there is no file. */
export const utf8Of = (bytes: ArrayBuffer | null) => bytes && decode(bytes, 'utf-8')

/** The text that a session's file is compared with: empty if the session added it. The editor's text keeps a byte order mark too. */
export const originalOf = (bytes: ArrayBuffer | null) => (bytes ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : '')

/** The text of a file, decoded as the server's `readable` in `search.rs` does; null if it isn't text, or there is no file. */
export function searchedTextOf(data: ArrayBuffer | null): string | null {
  if (!data) return null
  const bytes = new Uint8Array(data)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode(data, 'utf-16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode(data, 'utf-16be')
  if (bytes.includes(0) || new TextDecoder('latin1').decode(bytes.subarray(0, 5)) === '%PDF-') return null
  const isControl = (byte: number) => (byte < 32 && ![9, 10, 12, 13].includes(byte)) || byte === 127
  return utf8Of(data) ?? (bytes.some(isControl) ? null : decode(data, 'windows-1252'))
}

export type Content = { kind: 'text'; text: string } | { kind: 'binary'; bytes: ArrayBuffer } | { kind: 'missing' }

/** A file for showing its changes, or as an image. */
export function contentOf(bytes: ArrayBuffer | null): Content {
  if (!bytes) return { kind: 'missing' }
  const text = utf8Of(bytes)
  // Like git, which takes a file with a null in it for data.
  return text === null || text.includes('\0') ? { kind: 'binary', bytes } : { kind: 'text', text }
}
