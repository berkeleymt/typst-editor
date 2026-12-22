import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { useCallback, useMemo } from 'react'

import type { ChangedFile } from '@/lib/api'
import { type HistoryFilter, type LogEntry, logEntryQuery, logQuery } from '@/lib/history'
import { Button } from '@/ui/button'
import { EmptyState, Spinner } from '@/ui/feedback'
import { type Version, VersionList } from '@/ui/history'
import { History } from '@/ui/icons'
import { PaneHeader } from '@/ui/pane'
import { color } from '@/ui/tokens.stylex'
import { Entry } from './entry'
import { Filters } from './filters'
import { personOf } from './person'

const NARROW = '@media (max-width: 760px)'

const styles = stylex.create({
  screen: { display: 'flex', flexDirection: { default: 'row', [NARROW]: 'column' }, flexGrow: 1, minWidth: 0, height: '100%', minHeight: 0, overflowY: { default: 'visible', [NARROW]: 'auto' }, backgroundColor: color.panel, color: color.ink },
  side: {
    display: 'flex',
    flexDirection: 'column',
    width: { default: 320, [NARROW]: '100%' },
    height: { default: 'auto', [NARROW]: '40%' },
    flexShrink: 0,
    minHeight: { default: 0, [NARROW]: 200 },
    borderRightWidth: { default: 1, [NARROW]: 0 },
    borderBottomWidth: { default: 0, [NARROW]: 1 },
    borderColor: color.line,
  },
  list: { flexGrow: 1, minHeight: 0 },
  detail: { flexGrow: 1, minWidth: 0, minHeight: { default: 0, [NARROW]: 260 } },
  center: { display: 'grid', placeItems: 'center', height: '100%', color: color.ink3 },
})

const versionOf = (entry: LogEntry): Version => ({
  id: entry.id,
  summary: entry.summary,
  author: personOf(entry.author),
  at: new Date(entry.time * 1000),
  saved: entry.kind === 'saved',
})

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

type Props = {
  slug: string
  filter: HistoryFilter
  /** The open entry's id; the newest one when not given. */
  selected?: string
  onFilter: (filter: HistoryFilter) => void
  onSelect: (id: string) => void
  onBrowse: (commit: string) => void
}

/** Everything that happened in a workspace: the list on the left, what the chosen entry changed on the right. */
export function HistoryScreen({ slug, filter, selected, onFilter, onSelect, onBrowse }: Props) {
  const log = useInfiniteQuery(logQuery(slug, filter))
  const { data, hasNextPage, isFetching, fetchNextPage } = log
  const entries = useMemo(() => {
    // Something new shifts the pages after it, which can repeat an entry.
    const byId = new Map((data?.pages ?? []).flatMap((page) => page.entries).map((entry) => [entry.id, entry]))
    return [...byId.values()]
  }, [data])
  const versions = useMemo(() => entries.map(versionOf), [entries])

  const listed = selected ? entries.find((e) => e.id === selected) : entries[0]
  const isElsewhere = log.isSuccess && !listed && !!selected
  // Filtered to a file, the list only tells how that file's conflict was settled, not the commit's others.
  const isPartial = !!filter.path && listed?.kind === 'commit' && !!listed.resolved
  const linked = useQuery({ ...logEntryQuery(slug, listed?.id ?? selected ?? ''), enabled: isElsewhere || isPartial })
  const entry = isPartial ? (linked.data ?? (linked.isError ? listed : undefined)) : (listed ?? linked.data)
  const isAbout = useIsAbout(filter, data?.pages[0]?.names)

  const more = useCallback(() => {
    if (!isFetching) void fetchNextPage()
  }, [isFetching, fetchNextPage])
  const isFiltered = Object.values(filter).some(Boolean)

  return (
    <div {...stylex.props(styles.screen)}>
      <section aria-label="History" {...stylex.props(styles.side)}>
        <PaneHeader title="History" lined />
        <Filters slug={slug} filter={filter} onChange={onFilter} />
        <div {...stylex.props(styles.list)}>
          {log.isPending ? (
            <Loading />
          ) : versions.length > 0 ? (
            <VersionList
              versions={versions}
              selected={listed?.id ?? entry?.id}
              onSelect={onSelect}
              onMore={hasNextPage ? more : undefined}
              isLoadingMore={log.isFetchingNextPage}
            />
          ) : log.isError ? (
            <EmptyState title="Couldn't load the history" action={<Button onPress={() => log.refetch()}>Try again</Button>}>
              {log.error.message}
            </EmptyState>
          ) : (
            <EmptyState
              icon={<History size={20} />}
              title="Nothing here"
              action={isFiltered && <Button onPress={() => onFilter({})}>Show everything</Button>}
            >
              {isFiltered ? 'No commit or saved text matches these filters.' : 'Commits show up here.'}
            </EmptyState>
          )}
        </div>
      </section>
      <div {...stylex.props(styles.detail)}>
        {entry ? (
          <Entry key={entry.id} slug={slug} entry={entry} isAbout={isAbout} onShowFile={(path) => onFilter({ path })} onRestored={() => onSelect(entry.id)} onBrowse={onBrowse} />
        ) : log.isPending || linked.isFetching ? (
          <Loading />
        ) : (
          selected && versions.length > 0 && (
            <div {...stylex.props(styles.center)}>
              <EmptyState title="This version isn't in the list">Choose another one, or show everything.</EmptyState>
            </div>
          )
        )}
      </div>
    </div>
  )
}

const Loading = () => (
  <div role="status" aria-label="Loading" {...stylex.props(styles.center)}>
    <Spinner />
  </div>
)
