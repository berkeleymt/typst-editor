import { createFileRoute, redirect } from '@tanstack/react-router'

import { Button } from '@/components/ui/button'
import { meQuery } from '@/lib/api'

type Search = { return_to?: string; error?: string }

export const Route = createFileRoute('/login')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    return_to: typeof search.return_to === 'string' ? search.return_to : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  beforeLoad: async ({ context, search }) => {
    if (await context.queryClient.ensureQueryData(meQuery)) {
      throw redirect({ to: search.return_to ?? '/' })
    }
  },
  component: Login,
})

function Login() {
  const { return_to, error } = Route.useSearch()
  const href = `/auth/login?return_to=${encodeURIComponent(return_to ?? '/')}`

  return (
    <main className="grid min-h-svh place-items-center p-6">
      <div className="w-full max-w-sm space-y-6 text-center">
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight">BMT Typst</h1>
          <p className="text-sm text-muted-foreground">
            Sign in with the Discord account you use in the BMT server.
          </p>
        </div>
        {error && (
          <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">
            Couldn't sign you in: {error}
          </p>
        )}
        <Button asChild size="lg" className="w-full">
          <a href={href}>Sign in with Discord</a>
        </Button>
      </div>
    </main>
  )
}
