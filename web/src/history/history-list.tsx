import * as stylex from '@stylexjs/stylex'
import { useMemo } from 'react'

import type { LogEntry } from '@/lib/history'
import { Button } from '@/ui/button'
import { EmptyState, Spinner } from '@/ui/feedback'
import { type Version, VersionList } from '@/ui/history'
import { History } from '@/ui/icons'
import { color } from '@/ui/tokens.stylex'
import { Filters } from './filters'
import { personOf } from './person'
import type { WorkspaceHistory } from './use-history'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  list: { flexGrow: 1, minHeight: 0 },
  loading: { display: 'grid', placeItems: 'center', height: '100%', color: color.ink3 },
})

const versionOf = (entry: LogEntry): Version => ({
  id: entry.id,
  summary: entry.summary,
  author: personOf(entry.author),
  at: new Date(entry.time * 1000),
  saved: entry.kind === 'saved',
})

/** Everything that happened in the workspace, in the sidebar where the files are. */
export function HistoryList({ slug, history }: { slug: string; history: WorkspaceHistory }) {
  const { log, entries, filter, onFilter } = history
  const versions = useMemo(() => entries.map(versionOf), [entries])
  const isFiltered = Object.values(filter).some(Boolean)
  return (
    <section aria-label="History" {...stylex.props(styles.root)}>
      <Filters slug={slug} filter={filter} onChange={onFilter} />
      <div {...stylex.props(styles.list)}>
        {log.isPending ? (
          <div role="status" aria-label="Loading" {...stylex.props(styles.loading)}>
            <Spinner />
          </div>
        ) : versions.length > 0 ? (
          <VersionList
            bare
            versions={versions}
            selected={history.selected}
            onSelect={history.select}
            onMore={log.hasNextPage ? history.more : undefined}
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
  )
}
