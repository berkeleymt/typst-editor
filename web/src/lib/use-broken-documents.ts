import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { checkDocuments, type SessionView, sessionUrl } from './api'
import { typedTextArrived } from './live'

type Chosen = { slug: string; session: SessionView; paths: string[]; isSaving: boolean }

/** While people type, only a pause is checked. */
const PAUSE_MS = 800
/** The longest that pressing Commit waits; after it the commit goes ahead unchecked. */
const WAIT_MS = 10_000

const pause = (signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, PAUSE_MS)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    })
  })

/**
 * The documents that a commit of `paths` would break, from the latest check
 * that finished. The same files are checked again once their contents or the
 * default branch changed.
 */
export function useBrokenDocuments({ slug, session, paths, isSaving }: Chosen) {
  const queryClient = useQueryClient()
  const chosen = paths.toSorted()
  const version = [session.base_commit, ...session.files.filter((f) => paths.includes(f.path)).map((f) => f.blob)].join()
  const queryKey = ['broken-documents', slug, session.id, chosen, version, isSaving]
  const [isWaiting, setIsWaiting] = useState(false)
  const { data } = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      await pause(signal)
      return checkDocuments(slug, session.id, chosen, signal)
    },
    // What is found while text is still being saved is dropped once it is.
    enabled: chosen.length > 0 && !isSaving,
    placeholderData: keepPreviousData,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  })
  const shown = chosen.length > 0 && data ? data.broken : []

  /** Whether there are broken documents that aren't in `broken` yet; they are once this answers. A check that fails finds none, but this fails if what was just typed can't be checked. */
  async function findsMore() {
    // Text still being saved isn't in `version` yet, but the commit would have it.
    let checked = isSaving ? undefined : queryClient.getQueryData<typeof data>(queryKey)
    if (!checked) {
      setIsWaiting(true)
      try {
        await queryClient.cancelQueries({ queryKey })
        // Isn't part of the time that the check has.
        await typedTextArrived(sessionUrl(slug, session.id))
        checked = await checkDocuments(slug, session.id, chosen, AbortSignal.timeout(WAIT_MS)).catch(() => undefined)
        if (checked) queryClient.setQueryData(queryKey, checked)
      } finally {
        setIsWaiting(false)
      }
    }
    return !!checked?.broken.some(({ path }) => !shown.some((known) => known.path === path))
  }
  return { broken: shown, isWaiting, findsMore }
}
