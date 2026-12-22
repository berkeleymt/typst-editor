import { useQuery, useQueryClient } from '@tanstack/react-query'
import { draftDescription, type SessionView } from './api'

type Drafted = { slug: string; session: SessionView; paths: string[] }

/** Past this the server has given up too: it may wait 10 seconds before it asks the model again. */
const TIMEOUT_MS = 20_000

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
  const isChosen = (f: { path: string }) => chosen.includes(f.path)
  const version = [session.base_commit, session.files.filter(isChosen).map((f) => f.blob), session.changes.filter(isChosen)]
  // As text, because a list in a key also matches longer lists that start with it.
  const about = ['drafted-description', slug, session.id, JSON.stringify(chosen)]
  const cache = useQueryClient().getQueryCache()
  const { data, isLoading } = useQuery({
    queryKey: [...about, version],
    queryFn: ({ signal }) =>
      draftDescription(slug, session.id, chosen, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])),
    enabled: chosen.length > 0,
    placeholderData: () =>
      cache
        .findAll({ queryKey: about })
        .map((q) => q.state as { data?: { text: string | null }; dataUpdatedAt: number })
        .filter((s) => s.data?.text)
        .toSorted((a, b) => b.dataUpdatedAt - a.dataUpdatedAt)[0]?.data,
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
