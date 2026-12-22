/** The cache that `sw.js` answers from, so nothing is stored twice. */
const CACHE = 'typst-editor-v1'
/** Workspaces' own files, which signing out removes. */
export const WORKSPACE_CACHE = 'typst-editor-workspaces'

/**
 * Fetches something that never changes under its URL and keeps it for later
 * visits. The service worker does this too, but it isn't there on the first
 * visit or where a proxy refuses its script.
 */
export async function fetchKept(url: string): Promise<Response> {
  // Not there without HTTPS; reading fails when the browser's storage is full or blocked.
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined)
  const hit = await cache?.match(url).catch(() => undefined)
  if (hit) return hit
  const response = await fetch(url)
  if (response.status !== 200) throw new Error(`${url} answered ${response.status}`)
  if (cache && !(await cache.match(url).catch(() => undefined))) void cache.put(url, response.clone()).catch(() => {})
  return response
}

/** The same for a workspace file, by its blob id: its URL gives whatever version is current. */
export async function fetchBlob(url: string, blob: string): Promise<Uint8Array<ArrayBuffer>> {
  const cache = await globalThis.caches?.open(WORKSPACE_CACHE).catch(() => undefined)
  const name = `/kept/${blob}`
  const hit = await cache?.match(name).catch(() => undefined)
  if (hit) return new Uint8Array(await hit.arrayBuffer())
  const response = await fetch(url)
  if (response.status !== 200) throw new Error(`${url} answered ${response.status}`)
  const data = new Uint8Array(await response.arrayBuffer())
  // It may have been replaced since its id was read.
  if (cache && (await blobId(data)) === blob) void cache.put(name, new Response(data)).catch(() => {})
  return data
}

/** What Git calls a file with these contents. */
async function blobId(data: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-1', await new Blob([`blob ${data.length}\0`, data]).arrayBuffer())
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
