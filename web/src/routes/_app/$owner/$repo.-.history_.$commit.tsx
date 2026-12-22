import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { AccountMenu } from '@/components/account-menu'
import { BrowseVersion } from '@/history/browse-version'
import { workspaceQuery } from '@/lib/api'
import { Frame, Where } from '@/ui/frame'
import { lastShown } from '@/workspace/use-file-tabs'

export const Route = createFileRoute('/_app/$owner/$repo/-/history_/$commit')({
  validateSearch: (search: Record<string, unknown>): { file?: string } => ({
    file: typeof search.file === 'string' && search.file ? search.file : undefined,
  }),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(workspaceQuery(params.repo)),
  component: VersionPage,
})

function VersionPage() {
  const { owner, repo, commit } = Route.useParams()
  const { file } = Route.useSearch()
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
              { label: 'History', link: { to: '/$owner/$repo/-/history', params: { owner, repo }, search: { entry: commit } } },
            ]}
            here={commit.slice(0, 7)}
          />
          <AccountMenu />
        </>
      }
    >
      <BrowseVersion
        key={commit}
        slug={repo}
        commit={commit}
        file={file}
        onOpen={(file) => navigate({ search: { file }, replace: true })}
        onClose={() => navigate({ to: '/$owner/$repo/-/history', params: { owner, repo }, search: { entry: commit } })}
      />
    </Frame>
  )
}
