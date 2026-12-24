import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createContext, type ReactNode, use, useEffect, useMemo, useState } from 'react'

import { meQuery, sessionQuery } from '@/lib/api'
import { moveFound } from '@/lib/found'
import { SessionSocket } from '@/lib/live'
import { useResource } from '@/lib/use-resource'

type Held = { socket: SessionSocket | null; join: (session: string | null) => void }

const HeldSession = createContext<Held>({ socket: null, join: () => {} })

/**
 * Keeps the session that is being edited connected on the workspace's other
 * screens, so that undo still works after a look at the history.
 */
export function HoldSession({ slug, children }: { slug: string; children: ReactNode }) {
  const queryClient = useQueryClient()
  const { data: me } = useSuspenseQuery(meQuery)
  // Signed out, the last one stays: their edits are sent once they sign in again.
  const [person, setPerson] = useState(me?.id)
  if (me && me.id !== person) setPerson(me.id)
  const [session, join] = useState<string | null>(null)
  const socket = useResource(
    () => {
      if (!session || !person) return null
      const socket = SessionSocket.of(slug, session, person)
      socket.enter(
        () => void queryClient.invalidateQueries(sessionQuery(slug, session)),
        (now) => moveFound(queryClient, slug, session, now),
      )
      return socket
    },
    (socket) => socket?.leave(),
    [slug, session, person, queryClient],
  )
  const held = useMemo(() => ({ socket, join }), [socket])
  return <HeldSession value={held}>{children}</HeldSession>
}

/** The connection to `session`, once there is one. Leaves the session it had before. */
export function useSession(session: string | null): SessionSocket | null {
  const { socket, join } = use(HeldSession)
  useEffect(() => join(session), [join, session])
  return socket?.sessionId === session ? socket : null
}
