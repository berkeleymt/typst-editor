// Keeps what never changes under its URL (built assets with a hash in the
// name, fonts named by their contents, published package versions) so later
// visits don't download the compiler again, and keeps the last app shell so
// the editor still opens offline. Everything else goes to the network.
// src/lib/kept.ts uses the same one, and another for workspaces' own files.
const CACHE = 'typst-editor-v1'
const KEEP = [CACHE, 'typst-editor-workspaces']
const FOREVER = [/^\/assets\//, /^\/api\/typst\/fonts\/./, /^\/api\/typst\/packages\//]

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => !KEEP.includes(name)).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  )
})

async function cacheFirst(request) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(request)
  if (hit) return hit
  const response = await fetch(request)
  if (response.status === 200) await cache.put(request, response.clone())
  return response
}

async function shell(request) {
  const cache = await caches.open(CACHE)
  try {
    const response = await fetch(request)
    if (response.status === 200) await cache.put('/', response.clone())
    return response
  } catch (error) {
    const hit = await cache.match('/')
    if (hit) return hit
    throw error
  }
}

// Edits from a page that is going away, which can take its own requests with it.
self.addEventListener('message', (event) => {
  const { url, edits } = event.data ?? {}
  if (edits) event.waitUntil(fetch(url, { method: 'POST', body: edits }).catch(() => {}))
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (FOREVER.some((pattern) => pattern.test(url.pathname))) {
    event.respondWith(cacheFirst(request))
  } else if (request.mode === 'navigate' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/auth/')) {
    event.respondWith(shell(request))
  }
})
