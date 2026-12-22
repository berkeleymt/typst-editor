import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ChangedFile, SourcePlace } from '@/lib/api'
import { filesAtQuery, filesOf, type HistoryFilter, logEntryQuery, logQuery } from '@/lib/history'

/** Where in the history someone is, as the address keeps it. */
export type HistoryPlace = HistoryFilter & {
  /** The open entry, a commit's or a saved text's id; the newest one when not given. */
  entry?: string
  /** The file that is open as it was then, instead of what the commit changed. */
  old?: string
}

/** Picks the files the list is filtered to; nothing when it isn't filtered by place. */
function useIsAbout({ path, folder }: HistoryFilter, names?: string[]) {
  return useMemo(() => {
    if (path) {
      const had = new Set(names ?? [path])
      return (file: ChangedFile) => had.has(file.path) || (!!file.from && had.has(file.from))
    }
    if (folder) {
      const inside = (name: string) => name.startsWith(`${folder}/`)
      return (file: ChangedFile) => inside(file.path) || (!!file.from && inside(file.from))
    }
  }, [path, folder, names])
}

type Options = {
  slug: string
  /** Null while the history is closed. */
  place: HistoryPlace | null
  /** The commit the workspace is on now; the list is read again when it moves. */
  head?: string
  /** The names of the file the preview is kept on. */
  pinned: string[]
  /** The file that is open in the editor. */
  file?: string
  onChange: (place: HistoryPlace) => void
}

export type WorkspaceHistory = ReturnType<typeof useHistory>

/** The workspace's history while it is open: the list, the chosen entry, and the whole workspace as it was then. */
export function useHistory({ slug, place, head, pinned, file, onChange }: Options) {
  const isOpen = place !== null
  const { entry: selected, old, ...filter } = place ?? {}
  const queryClient = useQueryClient()
  const log = useInfiniteQuery({ ...logQuery(slug, filter), enabled: isOpen })
  const { data, isFetching, fetchNextPage } = log
  const seen = useRef(head)
  useEffect(() => {
    if (!head || seen.current === head) return
    const isFirst = seen.current === undefined
    seen.current = head
    if (!isFirst) for (const key of ['log', 'log-paths', 'log-people']) void queryClient.invalidateQueries({ queryKey: [key, slug] })
  }, [head, queryClient, slug])

  const entries = useMemo(() => {
    // Something new shifts the pages after it, which can repeat an entry.
    const byId = new Map((data?.pages ?? []).flatMap((page) => page.entries).map((entry) => [entry.id, entry]))
    return [...byId.values()]
  }, [data])
  const listed = selected ? entries.find((e) => e.id === selected) : entries[0]
  const isElsewhere = log.isSuccess && !listed && !!selected
  // Filtered to a file, the list only tells how that file's conflict was settled, not the commit's others.
  const isPartial = !!filter.path && listed?.kind === 'commit' && !!listed.resolved
  const linked = useQuery({ ...logEntryQuery(slug, listed?.id ?? selected ?? ''), enabled: isOpen && (isElsewhere || isPartial) })
  const entry = isPartial ? (linked.data ?? (linked.isError ? listed : undefined)) : (listed ?? linked.data)
  const isAbout = useIsAbout(filter, data?.pages[0]?.names)

  const commit = entry?.kind === 'commit' ? entry.id : undefined
  // Until the next version's files are here the last one's stay, so the preview doesn't start over.
  const tree = useQuery({ ...filesAtQuery(slug, commit ?? ''), enabled: isOpen && !!commit, placeholderData: keepPreviousData })
  const version = tree.data
  const paths = useMemo(() => version?.files.map((f) => f.path) ?? [], [version])

  const [goTo, setGoTo] = useState<SourcePlace | null>(null)
  // The file being previewed when a click in the preview led to another one.
  const [cameFrom, setCameFrom] = useState<{ main: string; to: string } | null>(null)
  const followed = old && cameFrom?.to === old ? cameFrom.main : undefined
  const changed = entry ? filesOf(entry).map((file) => file.path) : []
  const likely = old ? ['main.typ', followed, old] : [filter.path, 'main.typ', ...changed, file, ...paths]
  const main = [...pinned, ...likely].find((path) => !!path && path.endsWith('.typ') && paths.includes(path))

  const change = (next: Partial<HistoryPlace>) => onChange({ ...place, ...next })
  const open = (path: string) => {
    setCameFrom(null)
    setGoTo(null)
    change({ entry: entry?.id, old: path })
  }
  const first = [filter.path, 'main.typ', ...changed, paths[0]].find((path) => !!path && paths.includes(path))

  return {
    log,
    entries,
    entry,
    selected: listed?.id ?? entry?.id ?? selected,
    isLoadingEntry: log.isPending || linked.isFetching,
    isAbout,
    filter,
    /** The files as they were, for a commit. A saved text belongs to no version of the workspace. */
    version,
    /** What went wrong reading them. */
    versionError: tree.error,
    paths,
    main,
    old,
    goTo: goTo && goTo.path === old ? goTo : null,
    more: useCallback(() => {
      if (!isFetching) void fetchNextPage()
    }, [isFetching, fetchNextPage]),
    onFilter: (filter: HistoryFilter) => onChange(filter),
    select: (id: string) => change({ entry: id, old: undefined }),
    /** Opens a file as it was. */
    open,
    openAt(place: SourcePlace) {
      setGoTo({ ...place })
      setCameFrom(main ? { main, to: place.path } : null)
      change({ entry: entry?.id, old: place.path })
    },
    /** Opens the files as they were, starting with the likeliest one. */
    browse: first && commit && version?.commit === commit ? () => open(first) : undefined,
    showChanges: () => change({ old: undefined }),
  }
}
