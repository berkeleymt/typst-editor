import { useQuery, useQueryClient } from '@tanstack/react-query'
import { uncommittedPaths } from '@/workspace/use-file-change'
import { draftDescription, type SessionView, workspaceQuery } from './api'

type Drafted = { slug: string; session: SessionView; paths: string[] }

/** Past this the server has given up too: it may wait 10 seconds before it asks the model again. */
const TIMEOUT_MS = 20_000

/**
 * A description of a commit of `paths` (the ticked files), drafted by a model.
 * `text` is null while it is being written and when there is none: the model
 * is slow or down, or the workspace has drafts off. Never wait for it to commit.
 * When the files change it is drafted again, showing the old text meanwhile.
 */
export function useDraftedDescription({ slug, session, paths }: Drafted): { text: string | null; isPending: boolean } {
  const { data: workspace } = useQuery(workspaceQuery(slug))
  const isOn = workspace?.draft_descriptions ?? false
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
    enabled: isOn && chosen.length > 0,
    placeholderData: () =>
      cache
        .findAll({ queryKey: about })
        .map((q) => q.state as { data?: { text: string | null }; dataUpdatedAt: number })
        .filter((s) => s.data?.text)
        .toSorted((a, b) => b.dataUpdatedAt - a.dataUpdatedAt)[0]?.data,
    // Without a draft, the next time the changes are opened asks again.
    staleTime: ({ state }) => (state.data?.text ? Infinity : 0),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  // Turning drafts off also hides those already written.
  return { text: (isOn && data?.text) || null, isPending: isLoading }
}

/** Has the draft for all changed files ready before the changes are opened. */
export function DraftAhead({ slug, session }: Omit<Drafted, 'paths'>) {
  const clashing = new Set([...session.conflicts, ...session.unsettled].map((c) => c.path))
  useDraftedDescription({ slug, session, paths: uncommittedPaths(session).filter((path) => !clashing.has(path)) })
  return null
}
