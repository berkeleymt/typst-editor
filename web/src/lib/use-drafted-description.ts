import { hashKey, useQuery } from '@tanstack/react-query'
import { draftDescription, type SessionView } from './api'

type Drafted = { slug: string; session: SessionView; paths: string[] }

/** Past this the server has given up too; it stops waiting for the model sooner. */
const TIMEOUT_MS = 8000

/** The changed files that can be committed now: all but those with a conflict to settle first. */
export function committable({ changes, settled, conflicts }: SessionView): string[] {
  const clashing = new Set(conflicts.map((c) => c.path))
  return [...new Set([...changes.map((c) => c.path), ...settled])].filter((path) => !clashing.has(path))
}

/**
 * A description of a commit of `paths` (the ticked files), drafted by a model.
 * `text` is null while it is being written and when there is none: the model
 * is slow or down, or the workspace has drafts off. Never wait for it to commit.
 * When the files change it is drafted again, showing the old text meanwhile.
 */
export function useDraftedDescription({ slug, session, paths }: Drafted): { text: string | null; isPending: boolean } {
  const chosen = paths.toSorted()
  const version = [session.base_commit, ...session.files.filter((f) => chosen.includes(f.path)).map((f) => f.blob)].join()
  const { data, isLoading } = useQuery({
    queryKey: ['drafted-description', slug, session.id, chosen, version],
    queryFn: ({ signal }) =>
      draftDescription(slug, session.id, chosen, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])),
    enabled: chosen.length > 0,
    placeholderData: (old, query) => (hashKey([query?.queryKey[3]]) === hashKey([chosen]) ? old : undefined),
    gcTime: 0,
    // Without a draft, the next time the window opens asks again.
    staleTime: ({ state }) => (state.data?.text ? Infinity : 0),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  return { text: data?.text ?? null, isPending: isLoading }
}

/** Has the draft for all changed files ready before the Commit window opens. */
export function DraftAhead({ slug, session }: Omit<Drafted, 'paths'>) {
  useDraftedDescription({ slug, session, paths: committable(session) })
  return null
}
