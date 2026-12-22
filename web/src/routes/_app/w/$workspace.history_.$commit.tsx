import { useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { AccountMenu } from '@/components/account-menu'
import { BrowseVersion } from '@/history/browse-version'
import { repoOwner, workspaceQuery } from '@/lib/api'
import { Frame, Where } from '@/ui/frame'
import { lastShown } from '@/workspace/use-file-tabs'

export const Route = createFileRoute('/_app/w/$workspace/history_/$commit')({
  validateSearch: (search: Record<string, unknown>): { file?: string } => ({
    file: typeof search.file === 'string' && search.file ? search.file : undefined,
  }),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(workspaceQuery(params.workspace)),
  component: VersionPage,
})

function VersionPage() {
  const { workspace, commit } = Route.useParams()
  const { file } = Route.useSearch()
  const { data } = useSuspenseQuery(workspaceQuery(workspace))
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <Frame
      bar={
        <>
          <Where
            parents={[
              { label: 'BMT Typst', link: { to: '/' } },
              { label: repoOwner(data.repo) },
              { label: data.name, link: { to: '/w/$workspace', params: { workspace }, search: { file: lastShown(workspace) } } },
              { label: 'History', link: { to: '/w/$workspace/history', params: { workspace }, search: { entry: commit } } },
            ]}
            here={commit.slice(0, 7)}
          />
          <AccountMenu />
        </>
      }
    >
      <BrowseVersion
        key={commit}
        slug={workspace}
        commit={commit}
        file={file}
        onOpen={(file) => navigate({ search: { file }, replace: true })}
        onClose={() => navigate({ to: '/w/$workspace/history', params: { workspace }, search: { entry: commit } })}
      />
    </Frame>
  )
}
