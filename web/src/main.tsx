import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter, defaultParseSearch, defaultStringifySearch, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import '@fontsource-variable/ibm-plex-sans'
import '@fontsource-variable/ibm-plex-sans/wght-italic.css'
import './fonts/devin.css'
import './global.css'
import { routeTree } from './routeTree.gen'
import { watchInputKind } from './ui/input-kind'

// StyleX serves its CSS separately in development; the build puts it in the stylesheet.
if (import.meta.env.DEV) void import('virtual:stylex:runtime')

watchInputKind()

const queryClient = new QueryClient({
  // Without a connection it would otherwise neither run nor fail until there is one again.
  defaultOptions: { mutations: { networkMode: 'always' } },
})

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  parseSearch: (written) => {
    const search: Record<string, unknown> = defaultParseSearch(written)
    // The start of a commit's id can look like a number, as `3e03688` does.
    for (const [name, value] of new URLSearchParams(written)) if (/^(commit|at)$/.test(name) && /^[0-9a-f]+$/.test(value)) search[name] = value
    // Neither can what is searched for be anything but text.
    const words = new URLSearchParams(written).get('search')
    if (words !== null && typeof search.search !== 'string') search.search = words
    return search
  },
  // `?changes` instead of `?changes=`.
  stringifySearch: (search) => defaultStringifySearch(search).replace(/=(?=&|$)/g, ''),
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

// Keeps the compiler, fonts and packages in the browser so a second visit doesn't download them again.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  // Everything works without it, only not offline; some proxies refuse its script.
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
)
