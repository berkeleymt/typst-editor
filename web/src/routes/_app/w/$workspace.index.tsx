import { useMutation, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { Plus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { startSession, workspaceQuery } from '@/lib/api'
import { timeAgo } from '@/lib/utils'

export const Route = createFileRoute('/_app/w/$workspace/')({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(workspaceQuery(params.workspace)),
  component: WorkspacePage,
})

function WorkspacePage() {
  const { workspace: slug } = Route.useParams()
  const { data: workspace } = useSuspenseQuery(workspaceQuery(slug))
  const navigate = useNavigate()
  const canEdit = workspace.role !== 'view'

  const start = useMutation({
    mutationFn: () => startSession(slug),
    onSuccess: ({ id }) => navigate({ to: '/w/$workspace/s/$session', params: { workspace: slug, session: id } }),
  })

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <Link to="/" className="mb-4 inline-block text-xs text-muted-foreground hover:text-foreground">
        Workspaces
      </Link>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">{workspace.name}</h1>
          <p className="font-mono text-xs text-muted-foreground">
            {workspace.repo} · {workspace.default_branch}
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild variant="ghost" size="sm">
            <Link to="/w/$workspace/history" params={{ workspace: slug }}>
              History
            </Link>
          </Button>
          {canEdit && (
            <Button size="sm" onClick={() => start.mutate()} disabled={start.isPending}>
              <Plus />
              New session
            </Button>
          )}
        </div>
      </div>
      {start.error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Couldn't start a session: {start.error.message}
        </p>
      )}

      <h2 className="mt-8 text-sm font-medium text-muted-foreground">Open sessions</h2>
      {workspace.sessions.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">
          None. A session is where you edit; its changes reach {workspace.default_branch} when you commit.
        </p>
      ) : (
        <ul className="mt-2 divide-y rounded-lg border">
          {workspace.sessions.map((s) => (
            <li key={s.id}>
              <Link
                to="/w/$workspace/s/$session"
                params={{ workspace: slug, session: s.id }}
                className="flex items-baseline justify-between gap-4 px-4 py-3 hover:bg-accent"
              >
                <span className="min-w-0">
                  <span className="block font-medium">{s.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {s.changed.length === 0
                      ? 'No changes yet'
                      : `Changes ${s.changed.slice(0, 3).join(', ')}${s.changed.length > 3 ? ` and ${s.changed.length - 3} more` : ''}`}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  started {timeAgo(s.created_at)}, active {timeAgo(s.last_activity_at)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  )
}
