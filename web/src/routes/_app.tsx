import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, Outlet, redirect, useRouter } from '@tanstack/react-router'
import { LogOut } from 'lucide-react'
import { useEffect } from 'react'

import { Button } from '@/components/ui/button'
import { logout, meQuery } from '@/lib/api'
import { forgetDocuments, hasUnsentText } from '@/lib/live'

/** Heard by every tab, this one included: a document open in any would otherwise stay. */
const SIGNED_OUT = 'typst-editor:signed-out'

/** Everything behind sign-in. */
export const Route = createFileRoute('/_app')({
  beforeLoad: async ({ context, location }) => {
    if (!(await context.queryClient.ensureQueryData(meQuery))) {
      throw redirect({ to: '/login', search: { return_to: location.href } })
    }
  },
  component: AppLayout,
})

function AppLayout() {
  const { data: me } = useSuspenseQuery(meQuery)
  const queryClient = useQueryClient()
  const router = useRouter()

  useEffect(() => {
    const tabs = new BroadcastChannel(SIGNED_OUT)
    tabs.onmessage = async () => {
      // Everything fetched while signed in, revisions' text included.
      queryClient.clear()
      queryClient.setQueryData(meQuery.queryKey, null)
      await router.navigate({ to: '/login' })
      // After the editor has closed, so nothing is written again.
      await forgetDocuments()
    }
    return () => tabs.close()
  }, [queryClient, router])

  async function signOut() {
    if (hasUnsentText() && !window.confirm('Some of your edits haven’t reached the server yet. Sign out and lose them?')) return
    await logout()
    const tabs = new BroadcastChannel(SIGNED_OUT)
    tabs.postMessage(null)
    tabs.close()
  }

  return (
    <div className="flex h-svh flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between border-b px-4">
        <Link to="/" className="text-sm font-semibold">
          BMT Typst
        </Link>
        <div className="flex items-center gap-3">
          {me?.avatar_url && <img src={me.avatar_url} alt="" className="size-6 rounded-full" />}
          <span className="text-sm">{me?.name}</span>
          <Button variant="ghost" size="sm" onClick={signOut}>
            <LogOut />
            Sign out
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <Outlet />
      </div>
    </div>
  )
}
