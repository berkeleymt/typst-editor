import { useQuery } from '@tanstack/react-query'
import { draftDescription } from './api'

/** Past this the server has given up too; it stops waiting for the model sooner. */
const TIMEOUT_MS = 8000

/**
 * A description of a commit of `paths` (the ticked files), drafted by a model.
 * `text` is null while it is being written and when there is none: the model
 * is slow or down, or the workspace has drafts off. Never wait for it to commit.
 */
export function useDraftedDescription({ slug, session, paths }: { slug: string; session: string; paths: string[] }): {
  text: string | null
  isPending: boolean
} {
  const chosen = paths.toSorted()
  const { data, isLoading } = useQuery({
    queryKey: ['drafted-description', slug, session, chosen],
    queryFn: ({ signal }) =>
      draftDescription(slug, session, chosen, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])),
    enabled: chosen.length > 0,
    // The files may have changed by the next time the window opens.
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  })
  return { text: data?.text ?? null, isPending: isLoading }
}
