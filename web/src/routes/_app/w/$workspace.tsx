import { createFileRoute, Outlet, redirect } from '@tanstack/react-router'

import { workspaceQuery } from '@/lib/api'
import { HoldSession } from '@/workspace/held-session'

export const Route = createFileRoute('/_app/w/$workspace')({
  // The server ignores case in a workspace's name, but what this browser keeps for one is stored under its exact name.
  beforeLoad: async ({ context, params, location }) => {
    // If this fails, the page's own loader asks again, and the page says what is wrong.
    const workspace = await context.queryClient.ensureQueryData(workspaceQuery(params.workspace)).catch(() => null)
    if (workspace && workspace.name !== params.workspace) {
      throw redirect({ href: location.href.replace(/^\/w\/[^/?#]+/i, `/w/${workspace.name}`), replace: true })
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
