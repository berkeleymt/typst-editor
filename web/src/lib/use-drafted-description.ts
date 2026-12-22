import { hashKey, useQuery } from '@tanstack/react-query'
import { draftDescription } from './api'

type Drafted = { slug: string; session: string; paths: string[]; version: string }

/** Past this the server has given up too; it stops waiting for the model sooner. */
const TIMEOUT_MS = 8000

/**
 * A description of a commit of `paths` (the ticked files), drafted by a model.
 * `text` is null while it is being written and when there is none: the model
 * is slow or down, or the workspace has drafts off. Never wait for it to commit.
 * Another `version` of the same files is drafted again, showing the old text meanwhile.
 */
export function useDraftedDescription({ slug, session, paths, version }: Drafted): { text: string | null; isPending: boolean } {
  const chosen = paths.toSorted()
  const { data, isLoading } = useQuery({
    queryKey: ['drafted-description', slug, session, chosen, version],
    queryFn: ({ signal }) =>
      draftDescription(slug, session, chosen, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])),
    enabled: chosen.length > 0,
    placeholderData: (old, query) => (hashKey([query?.queryKey[3]]) === hashKey([chosen]) ? old : undefined),
    // Asked for again the next time only if there was none.
    staleTime: (query) => (query.state.data?.text ? Infinity : 0),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  return { text: data?.text ?? null, isPending: isLoading }
}
