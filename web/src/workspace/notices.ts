import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useEffectEvent } from 'react'

import { meQuery } from '@/lib/api'
import type { SessionNotice, SessionSocket } from '@/lib/live'
import { toast } from '@/ui/toast'

/** Says when someone else replaces text you may be working on, with a way to what was there before. */
export function useNoticeToasts(slug: string, socket: SessionSocket | null) {
  const { data: me } = useQuery(meQuery)
  const navigate = useNavigate()

  const say = useEffectEvent((notice: SessionNotice) => {
    if (notice.by.id === me?.id) return
    const all = notice.type === 'restored_all'
    const saved = all ? notice.files.some((file) => file.saved) : notice.saved
    const title = all
      ? `${notice.by.name} restored the whole workspace to an earlier version`
      : notice.type === 'restored'
        ? `${notice.by.name} restored ${notice.path} to an earlier version`
        : notice.type === 'undone'
          ? `${notice.by.name} undid an earlier change to ${notice.path}`
          : `${notice.by.name} discarded the changes in ${notice.path}`
    const search = all ? {} : { path: notice.path, entry: notice.saved ?? undefined }
    toast({
      tone: 'ok',
      stays: true,
      title,
      detail: saved ? 'What was there before is in the history.' : undefined,
      action: saved ? { label: 'Show it', run: () => void navigate({ to: '/w/$workspace/history', params: { workspace: slug }, search }) } : undefined,
    })
  })

  useEffect(() => {
    if (!socket) return
    const read = () => {
      for (const notice of socket.getNotices()) {
        socket.dismissNotice(notice)
        say(notice)
      }
    }
    read()
    const unsubscribe = socket.subscribe(read)
    return () => void unsubscribe()
  }, [socket])
}
