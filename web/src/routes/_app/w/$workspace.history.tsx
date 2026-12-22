import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { HistoryScreen } from '@/history/history-screen'
import type { HistoryFilter } from '@/lib/history'
import { IconButton } from '@/ui/button'
import { X } from '@/ui/icons'

type Search = HistoryFilter & {
  /** The open entry: a commit's or a saved text's id. */
  entry?: string
}

const word = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

export const Route = createFileRoute('/_app/w/$workspace/history')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    path: word(search.path),
    folder: word(search.folder),
    person: word(search.person),
    author: word(search.author),
    entry: word(search.entry),
  }),
  component: HistoryPage,
})

function HistoryPage() {
  const { workspace } = Route.useParams()
  const { entry, ...filter } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <HistoryScreen
      slug={workspace}
      filter={filter}
      selected={entry}
      back={
        <IconButton label="Close history" size="sm" onPress={() => navigate({ to: '/w/$workspace', params: { workspace } })}>
          <X size={15} />
        </IconButton>
      }
      // Replaced, so going back leaves the history instead of stepping through everything looked at.
      onFilter={(filter) => navigate({ search: filter, replace: true })}
      onSelect={(id) => navigate({ search: (old) => ({ ...old, entry: id }), replace: true })}
      onBrowse={(commit) => navigate({ to: '/w/$workspace/history/$commit', params: { workspace, commit } })}
    />
  )
}
