import * as stylex from '@stylexjs/stylex'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Outlet, redirect, useRouter } from '@tanstack/react-router'
import { useEffect } from 'react'

import { meQuery } from '@/lib/api'
import { forgetDocuments, hasUnsentText, SIGNED_OUT } from '@/lib/live'
import { adoptOldEdits } from '@/lib/old-storage'
import { Toaster } from '@/ui/toast'

const styles = stylex.create({
  screen: { display: 'flex', flexDirection: 'column', height: '100svh', overflow: 'auto' },
})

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
  const queryClient = useQueryClient()
  const router = useRouter()
  const { data: me } = useQuery(meQuery)
  const person = me?.id

  useEffect(() => {
    if (person) void adoptOldEdits(person)
  }, [person])

  useEffect(() => {
    const tabs = new BroadcastChannel(SIGNED_OUT)
    tabs.onmessage = async () => {
      // Signed out in another tab, which can't know. What is on screen stays, and signing in again sends the edits.
      if (hasUnsentText()) {
        queryClient.removeQueries({ type: 'inactive' })
        return forgetDocuments()
      }
      // Everything fetched while signed in, revisions' text included.
      queryClient.clear()
      queryClient.setQueryData(meQuery.queryKey, null)
      await router.navigate({ to: '/login' })
      // After the editor has closed, so nothing is written again.
      await forgetDocuments()
    }
    return () => tabs.close()
  }, [queryClient, router])

  return (
    <div {...stylex.props(styles.screen)}>
      <Outlet />
      <Toaster />
    </div>
  )
}
