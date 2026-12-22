import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import '@fontsource-variable/ibm-plex-sans'
import '@fontsource-variable/ibm-plex-sans/wght-italic.css'
import './fonts/devin.css'
import './global.css'
import './index.css'
import { routeTree } from './routeTree.gen'
import { watchInputKind } from './ui/input-kind'

// StyleX serves its CSS separately in development; the build puts it in the stylesheet.
if (import.meta.env.DEV) void import('virtual:stylex:runtime')

watchInputKind()

const queryClient = new QueryClient()

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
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
