import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useEffectEvent } from 'react'

import { changesOf, type FinishedId, writeAddress } from '@/lib/address'
import { meQuery, repoParams } from '@/lib/api'
import { findAgain } from '@/lib/found'
import type { SessionNotice, SessionSocket } from '@/lib/live'
import { toast } from '@/ui/toast'

function titleOf(notice: SessionNotice): string {
  switch (notice.type) {
    case 'restored_all':
      return `${notice.by.name} restored the whole workspace to an earlier version`
    case 'restored':
      return `${notice.by.name} restored ${notice.path} to an earlier version`
    case 'undone':
      return `${notice.by.name} undid an earlier change to ${notice.path}${notice.conflict ? ', which left a conflict' : ''}`
    case 'discarded':
      return `${notice.by.name} discarded the changes in ${notice.path}`
  }
}

/** Says when someone else replaces text you may be working on, with a way to what was there before. */
export function useNoticeToasts(repo: string, socket: SessionSocket | null) {
  const { data: me } = useQuery(meQuery)
  const navigate = useNavigate()
  const router = useRouter()

  const client = useQueryClient()

  const say = useEffectEvent((notice: SessionNotice) => {
    if (notice.by.id === me?.id) return
    const saved = notice.type === 'restored_all' ? notice.files.find((file) => file.saved)?.saved : notice.saved
    const place = saved && ({ to: '/$owner/$repo/$', params: repoParams(repo), search: writeAddress(changesOf(saved as FinishedId)).search } as const)
    toast({
      tone: 'ok',
      stays: true,
      title: titleOf(notice),
      detail: saved ? 'What was there before is in the history.' : undefined,
      action: place ? { label: 'Show it', href: router.buildLocation(place).href, run: () => void navigate(place) } : undefined,
    })
  })

  useEffect(() => {
    if (!socket) return
    const read = () => {
      for (const notice of socket.getNotices()) {
        socket.dismissNotice(notice)
        // What was found in the text before it isn't there any more.
        void findAgain(client, socket.workspace, socket.sessionId)
        say(notice)
      }
    }
    read()
    const unsubscribe = socket.subscribe(read)
    return () => void unsubscribe()
  }, [socket, client])
}
