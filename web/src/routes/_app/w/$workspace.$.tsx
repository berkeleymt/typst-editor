import { createFileRoute, redirect } from '@tanstack/react-router'

import { repoParams, workspaceQuery } from '@/lib/api'
import { rememberEditing } from '@/lib/editing'
import { isRefusal, NoAccess } from '@/workspace/no-access'

/** Links from when addresses had the workspace's name instead of its repository, and the open file in `?file=`. */
export const Route = createFileRoute('/_app/w/$workspace/$')({
  validateSearch: (search: Record<string, unknown>) => search,
  beforeLoad: async ({ context, params: { workspace, _splat = '' }, search: { file, ...search } }) => {
    const { name, repo } = await context.queryClient.ensureQueryData(workspaceQuery(workspace))
    const params = repoParams(repo)
    const [screen, id] = _splat.split('/')
    if (screen === 'history') {
      throw id
        ? redirect({ to: '/$owner/$repo/-/history/$commit', params: { ...params, commit: id }, search: { file: file as string | undefined }, replace: true })
        : redirect({ to: '/$owner/$repo/-/history', params, search, replace: true })
    }
    // Each session had an address of its own once.
    if (screen === 's') rememberEditing(name, true)
    throw redirect({ to: '/$owner/$repo/$', params: { ...params, _splat: typeof file === 'string' ? file : undefined }, search: { changes: search.changes as string | undefined }, replace: true })
  },
  errorComponent: RefusedPage,
})

function RefusedPage({ error }: { error: unknown }) {
  const { workspace: slug } = Route.useParams()
  if (!isRefusal(error)) throw error
  return <NoAccess slug={slug} />
}
