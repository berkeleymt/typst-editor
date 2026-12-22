import { createFileRoute, notFound, Outlet, redirect } from '@tanstack/react-router'

import { workspaceQuery } from '@/lib/api'
import { HoldSession } from '@/workspace/held-session'

export const Route = createFileRoute('/_app/$owner/$repo')({
  // Case is ignored in a repository's name, but what this browser keeps for a workspace is stored under its exact name.
  beforeLoad: async ({ context, params: { owner, repo }, location }) => {
    const { repo: exact } = await context.queryClient.ensureQueryData(workspaceQuery(repo))
    const asked = `${owner}/${repo}`
    if (asked.toLowerCase() !== exact.toLowerCase()) throw notFound()
    if (asked !== exact) throw redirect({ href: location.href.replace(/^\/[^/]+\/[^/?#]+/, `/${exact}`), replace: true })
  },
  component: WorkspaceLayout,
})

function WorkspaceLayout() {
  const { repo: slug } = Route.useParams()
  return (
    <HoldSession key={slug} slug={slug}>
      <Outlet />
    </HoldSession>
  )
}
