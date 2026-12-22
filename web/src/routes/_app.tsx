import { createFileRoute, Outlet, redirect } from '@tanstack/react-router'

import { meQuery } from '@/lib/api'
import { Toaster } from '@/ui/toast'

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
  return (
    <div className="flex h-svh flex-col overflow-auto">
      <Outlet />
      <Toaster />
    </div>
  )
}
