import { createFileRoute, Outlet, redirect } from '@tanstack/react-router'

import { workspaceQuery } from '@/lib/api'
import { HoldSession } from '@/workspace/held-session'

export const Route = createFileRoute('/_app/w/$workspace')({
  // The server ignores case in a workspace's name, but what this browser keeps for one is stored under its exact name.
  beforeLoad: async ({ context, params, location }) => {
    const { name } = await context.queryClient.ensureQueryData(workspaceQuery(params.workspace))
    if (name !== params.workspace) {
      throw redirect({ href: location.href.replace(/^\/w\/[^/?#]+/i, `/w/${name}`), replace: true })
    }
  },
  component: WorkspaceLayout,
})

function WorkspaceLayout() {
  const { workspace: slug } = Route.useParams()
  return (
    <HoldSession key={slug} slug={slug}>
      <Outlet />
    </HoldSession>
  )
}
