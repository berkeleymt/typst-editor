import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import { commitUrl, mainQuery, type MainView, sessionQuery, sessionUrl, type SessionView } from '@/lib/api'
import { filesAtQuery } from '@/lib/history'

/** The files on screen and where to load them from: the session's, or a commit's to only read. */
export type Version =
  | { kind: 'editing'; session: SessionView; files: SessionView['files']; url: string }
  | { kind: 'reading'; commit: string; files: MainView['files']; url: string }

/**
 * The version on screen, once it has loaded: `browsed` if there is one, or else
 * the session, or else the newest commit. The session is `joined` also while an
 * older commit is on screen.
 */
export function useVersion(slug: string, sessionId: string | null, browsed: string | undefined) {
  const { data: joined } = useQuery({ ...sessionQuery(slug, sessionId ?? ''), enabled: sessionId !== null })
  const { data: newest } = useQuery({ ...mainQuery(slug), enabled: sessionId === null && !browsed })
  const { data: older, error: missing } = useQuery({ ...filesAtQuery(slug, browsed ?? ''), enabled: !!browsed })
  const version = useMemo((): Version | undefined => {
    if (sessionId && !browsed) return joined && { kind: 'editing', session: joined, files: joined.files, url: sessionUrl(slug, sessionId) }
    const main = browsed ? older : newest
    return main && { kind: 'reading', commit: main.commit, files: main.files, url: commitUrl(slug, main.commit) }
  }, [slug, sessionId, browsed, joined, older, newest])
  return { version, joined, missing }
}
