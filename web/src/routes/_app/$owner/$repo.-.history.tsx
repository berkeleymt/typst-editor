import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { AccountMenu } from '@/components/account-menu'
import { HistoryScreen } from '@/history/history-screen'
import { workspaceQuery } from '@/lib/api'
import type { HistoryFilter } from '@/lib/history'
import { Frame, Where } from '@/ui/frame'
import { lastShown } from '@/workspace/use-file-tabs'

type Search = HistoryFilter & {
  /** The open entry: a commit's or a saved text's id. */
  entry?: string
}

const word = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

export const Route = createFileRoute('/_app/$owner/$repo/-/history')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    path: word(search.path),
    folder: word(search.folder),
    person: word(search.person),
    author: word(search.author),
    entry: word(search.entry),
  }),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(workspaceQuery(params.repo)),
  component: HistoryPage,
})

function HistoryPage() {
  const { owner, repo } = Route.useParams()
  const { entry, ...filter } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <Frame
      bar={
        <>
          <Where
            parents={[
              { label: 'BMT Typst', link: { to: '/' } },
              { label: owner },
              { label: repo, link: { to: '/$owner/$repo/$', params: { owner, repo, _splat: lastShown(repo) } } },
            ]}
            here="History"
          />
          <AccountMenu />
        </>
      }
    >
      <HistoryScreen
        slug={repo}
        filter={filter}
        selected={entry}
        // Replaced, so going back leaves the history instead of stepping through everything looked at.
        onFilter={(filter) => navigate({ search: filter, replace: true })}
        onSelect={(id) => navigate({ search: (old) => ({ ...old, entry: id }), replace: true })}
        onBrowse={(commit) => navigate({ to: '/$owner/$repo/-/history/$commit', params: { owner, repo, commit } })}
      />
    </Frame>
  )
}
