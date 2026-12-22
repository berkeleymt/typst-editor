import { keepPreviousData, useQuery } from '@tanstack/react-query'

import { filesAtQuery, filesOf, logEntryQuery } from '@/lib/history'

/** The entry open in a tab and, if it is a commit, the whole workspace as it was then, for the preview. */
export function useCommit(slug: string, id: string | undefined, prefer: string[]) {
  const { data: entry, error } = useQuery({ ...logEntryQuery(slug, id ?? ''), enabled: !!id })
  const commit = entry?.kind === 'commit' ? entry.id : undefined
  // The last commit's files stay until the next one's are here, so the pages change once.
  const { data: tree } = useQuery({ ...filesAtQuery(slug, commit ?? ''), enabled: !!commit, placeholderData: keepPreviousData })
  const version = id && entry?.kind !== 'saved' ? tree : undefined
  const paths = new Set(version?.files.map((file) => file.path))
  const changed = entry ? filesOf(entry).map((file) => file.path) : []
  const main = [...prefer, 'main.typ', ...changed, ...paths].find((path) => path.endsWith('.typ') && paths.has(path))
  return { entry, error, version, main }
}
