import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import { ApiError, commitUrl, mainQuery, type MainView, sessionQuery, sessionUrl, type SessionView } from '@/lib/api'
import { filesAtQuery } from '@/lib/history'

/** The files on screen and where to load them from: the session's, or a commit's to only read. */
export type Version =
  | { kind: 'editing'; session: SessionView; files: SessionView['files']; url: string }
  | { kind: 'reading'; commit: string; files: MainView['files']; url: string }

/**
 * The version on screen, once it has loaded: `browsed` if there is one, or else
 * the one that is there `now`, which is the session or else the newest commit.
 */
export function useVersion(slug: string, sessionId: string | null, browsed: string | undefined) {
  const { data: session } = useQuery({ ...sessionQuery(slug, sessionId ?? ''), enabled: sessionId !== null })
  const { data: newest } = useQuery({ ...mainQuery(slug), enabled: sessionId === null })
  const { data: older, error: missing } = useQuery({
    ...filesAtQuery(slug, browsed ?? ''),
    enabled: !!browsed,
    // Asking again only helps when the answer didn't come, not when there is no such commit.
    retry: (failures, error) => failures < 3 && !(error instanceof ApiError && error.status === 404),
  })
  const now = useMemo((): Version | undefined => {
    if (sessionId) return session && { kind: 'editing', session, files: session.files, url: sessionUrl(slug, sessionId) }
    return newest && reading(slug, newest)
  }, [slug, sessionId, session, newest])
  const then = useMemo(() => older && reading(slug, older), [slug, older])
  return { version: browsed ? then : now, now, missing }
}

const reading = (slug: string, { commit, files }: MainView): Version => ({ kind: 'reading', commit, files, url: commitUrl(slug, commit) })
