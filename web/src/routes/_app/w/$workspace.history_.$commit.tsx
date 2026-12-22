import { createFileRoute, useNavigate } from '@tanstack/react-router'

import { BrowseVersion } from '@/history/browse-version'

export const Route = createFileRoute('/_app/w/$workspace/history_/$commit')({
  validateSearch: (search: Record<string, unknown>): { file?: string } => ({
    file: typeof search.file === 'string' && search.file ? search.file : undefined,
  }),
  component: VersionPage,
})

function VersionPage() {
  const { workspace, commit } = Route.useParams()
  const { file } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <BrowseVersion
      key={commit}
      slug={workspace}
      commit={commit}
      file={file}
      onOpen={(file) => navigate({ search: { file }, replace: true })}
      onClose={() => navigate({ to: '/w/$workspace/history', params: { workspace }, search: { entry: commit } })}
    />
  )
}
