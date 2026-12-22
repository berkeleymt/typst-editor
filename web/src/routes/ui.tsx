import { createFileRoute } from '@tanstack/react-router'

import { Gallery, type PageId, pageIds } from '@/gallery/gallery'

export const Route = createFileRoute('/ui')({
  validateSearch: (search: Record<string, unknown>): { page?: PageId } => ({
    page: pageIds.find((id) => id === search.page),
  }),
  component: Page,
})

function Page() {
  const { page = 'foundations' } = Route.useSearch()
  return <Gallery page={page} />
}
