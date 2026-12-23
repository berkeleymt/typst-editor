import { createFileRoute, redirect } from '@tanstack/react-router'

import { repoParams, workspaceQuery } from '@/lib/api'
import type { FinishedId } from '@/lib/address'
import { rememberEditing } from '@/lib/editing'
import { isRefusal, NoAccess } from '@/workspace/no-access'

/** Links from when addresses had the workspace's name instead of its repository, and the open file in `?file=`. */
export const Route = createFileRoute('/_app/w/$workspace/$')({
  validateSearch: (search: Record<string, unknown>) => search as Partial<Record<string, string>>,
  beforeLoad: async ({ context, params: { workspace, _splat = '' }, search: { file, path, folder, entry, changes, commit, at } }) => {
    const { name, repo } = await context.queryClient.ensureQueryData(workspaceQuery(workspace))
    const [screen, id] = _splat.split('/')
    // Each session had an address of its own once.
    if (screen === 's') rememberEditing(name, true)
    // The history had screens of its own too: `history?entry=` for one commit, `history/<commit>` for the files at it, and `history` for the list.
    const isHistory = screen === 'history'
    const isList = isHistory && !id && !entry
    const commitId = (isHistory && id) || at || commit || entry
    const isChanges = changes !== undefined || (!at && !!(commit ?? entry))
    throw redirect({
      to: '/$owner/$repo/$',
      params: { ...repoParams(repo), _splat: isChanges || isList ? undefined : (file ?? path) },
      search: { changes: isChanges ? '' : undefined, file: changes === 'all' ? undefined : changes, commit: commitId as FinishedId | undefined, history: isList ? (path ?? `${folder ?? ''}/`) : undefined },
      replace: true,
    })
  },
  errorComponent: RefusedPage,
})

function RefusedPage({ error }: { error: unknown }) {
  const { workspace: slug } = Route.useParams()
  if (!isRefusal(error)) throw error
  return <NoAccess slug={slug} />
}
