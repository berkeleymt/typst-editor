/** The cache that `sw.js` answers from, so nothing is stored twice. */
const CACHE = 'typst-editor-v1'

/**
 * Fetches something that never changes under its URL and keeps it for later
 * visits. The service worker does this too, but it isn't there on the first
 * visit or where a proxy refuses its script. `name` is what it is kept under,
 * for something that several URLs have.
 */
export async function fetchKept(url: string, name = url): Promise<Response> {
  // Not there without HTTPS; reading fails when the browser's storage is full or blocked.
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined)
  const hit = await cache?.match(name).catch(() => undefined)
  if (hit) return hit
  const response = await fetch(url)
  if (response.status !== 200) throw new Error(`${url} answered ${response.status}`)
  if (cache && !(await cache.match(name).catch(() => undefined))) void cache.put(name, response.clone()).catch(() => {})
  return response
}
