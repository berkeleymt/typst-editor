import * as stylex from '@stylexjs/stylex'
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useDeferredValue, useMemo, useRef } from 'react'
import { Dialog, DialogTrigger, GridList, GridListItem, GridListLoadMoreItem, Input, SearchField } from 'react-aria-components'

import type { SessionView } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { type HistoryAbout, type LogEntry, logQuery } from '@/lib/history'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Avatar } from '@/ui/avatar'
import { Button, IconButton, IconLink } from '@/ui/button'
import { EmptyState, Spinner } from '@/ui/feedback'
import { FolderOpen, GitBranch, Search, X } from '@/ui/icons'
import { RowLink } from '@/ui/link'
import { Floating } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, radius, text } from '@/ui/tokens.stylex'
import { type CommitForm, picksOf } from '@/workspace/changes-panel'
import { LineCounts } from '@/workspace/line-counts'
import { uncommittedPaths } from '@/workspace/use-file-change'
import { type GraphRow, layOut } from './graph'
import { personOf } from './person'

const styles = stylex.create({
  box: { display: 'flex', flexDirection: 'column', width: 520, maxWidth: '92vw', height: 420, maxHeight: 'inherit', outline: 'none' },
  search: { display: 'flex', alignItems: 'center', gap: 8, height: 40, flexShrink: 0, paddingInline: 12, borderBottomWidth: 1, borderColor: color.line, color: color.ink3 },
  input: { flexGrow: 1, minWidth: 0, height: '100%', color: color.ink, outline: 'none', '::-webkit-search-cancel-button': { display: 'none' } },
  only: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, maxWidth: 220, height: 24, paddingInlineStart: 8, borderRadius: radius.inner, backgroundColor: color.pressed, color: color.ink2, fontSize: text.small },
  list: { flexGrow: 1, minHeight: 0, overflow: 'auto', padding: 4, outline: 'none' },
  row: { display: 'flex', alignItems: 'center', height: 30, borderRadius: radius.control, cursor: 'default', userSelect: 'none', outline: 'none' },
  content: { display: 'flex', alignItems: 'center', gap: 8, height: '100%', minWidth: 0, paddingInlineEnd: 8 },
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed },
  graph: { flexShrink: 0, color: color.ink3 },
  when: { flexShrink: 0, width: 58, textAlign: 'end', fontSize: text.small, color: color.ink3, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  working: { color: color.accentText },
  quiet: { color: color.ink3 },
  count: { flexShrink: 0, fontSize: text.small, color: color.ink3, fontVariantNumeric: 'tabular-nums' },
  branch: { display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, maxWidth: 140, paddingInline: 5, borderWidth: 1, borderColor: color.line, borderRadius: radius.inner, fontSize: text.small, color: color.ink2 },
  icon: { flexShrink: 0 },
  browse: { display: 'flex', marginInlineEnd: 8 },
  away: { opacity: 0 },
  center: { display: 'grid', placeItems: 'center', flexGrow: 1, minHeight: 0, color: color.ink3 },
  more: { display: 'grid', placeItems: 'center', height: 30, color: color.ink3 },
})

/** More branches than this side by side share the last line. */
const MOST_LANES = 8

const laneX = (lane: number) => 10 + 10 * Math.min(lane, MOST_LANES - 1)

/** One row of the graph: a line for each branch, joined where one starts from another. Saved texts sit beside them. */
function Graph({ entry, row, width }: { entry: LogEntry; row: GraphRow | undefined; width: number }) {
  const x = laneX(row?.lane ?? (entry.kind === 'saved' ? 1 : 0))
  return (
    <svg aria-hidden width={width} height={30} fill="none" stroke="currentColor" strokeWidth={1.5} {...stylex.props(styles.graph)}>
      {row?.above.map((lane) => <path key={`above ${lane}`} d={`M${laneX(lane)} 0V15`} />)}
      {row?.below.map((lane) => <path key={`below ${lane}`} d={`M${laneX(lane)} 15V30`} />)}
      {row?.joining.map((lane) => <path key={`joining ${lane}`} d={`M${laneX(lane)} 0C${laneX(lane)} 10 ${x + 8} 15 ${x} 15`} />)}
      {row && entry.kind === 'commit' && entry.resolved && <path d={`M${x} 15C${x + 7} 15 ${laneX(row.free)} 19 ${laneX(row.free)} 27`} />}
      {entry.kind === 'commit' ? <circle cx={x} cy={15} r={3.5} fill="currentColor" stroke="none" /> : <circle cx={x} cy={15} r={3} />}
    </svg>
  )
}

/** The edits on top of the branch, not committed yet. */
export type WorkingCopy = {
  session: SessionView
  /** How they are about to be committed. */
  form: CommitForm
}

/** What the next commit would be called: what was typed, or a draft of it. */
function useDescription(slug: string, { session, form }: WorkingCopy) {
  const renames = new Map(session.changes.flatMap((c) => (c.kind === 'renamed' ? [[c.path, c.from] as const] : [])))
  const { picked } = picksOf(session, renames, form.left)
  const typed = firstLine(form.typed)
  const { text } = useDraftedDescription({ slug, session, paths: typed ? [] : picked })
  return { typed, draft: firstLine(text) }
}

type LogCommit = Extract<LogEntry, { kind: 'commit' }>

const sum = (counts: number[]) => counts.reduce((total, n) => total + n, 0)

const firstLine = (text: string | null) => text?.trim().split('\n')[0] ?? ''

function WorkingTitle({ slug, working }: { slug: string; working: WorkingCopy }) {
  const { typed, draft } = useDescription(slug, working)
  return (
    <span title={typed || draft || undefined} {...stylex.props(shared.grow, shared.truncate, !typed && !!draft && styles.quiet)}>
      {typed || draft || 'Uncommitted changes'}
    </span>
  )
}

const WORKING_COPY = 'working-copy'

type Props = {
  slug: string
  /** The default branch's name. */
  branch: string
  /** A `BranchButton` or `CommitButton`. */
  trigger: ReactNode
  /** Null while it is closed. */
  about: HistoryAbout | null
  onAbout: (about: HistoryAbout | null) => void
  query: string
  onQuery: (query: string) => void
  /** Listed above the commits. Null while not editing. */
  working: WorkingCopy | null
  /** Of one file, if its history is what is open. */
  onOpenWorking: (path?: string) => void
  hrefOfWorking: (path?: string) => string
  /** The entry open in a tab. */
  selected?: string
  /** With every name the file has had, if these are a file's. */
  onOpen: (entry: LogEntry, names: string[]) => void
  hrefOf: (id: string) => string
  /** Shows the whole workspace as it was at a commit. */
  onBrowse: (commit: string) => void
  hrefOfBrowsing: (commit: string) => string
}

/** The commits, opened from what the bottom bar says is on screen. */
export function HistoryMenu({ about, onAbout, trigger, ...list }: Props) {
  return (
    <DialogTrigger isOpen={about !== null} onOpenChange={(isOpen) => onAbout(isOpen ? { kind: 'all' } : null)}>
      {trigger}
      <Floating placement="bottom end">
        <Dialog aria-label="History" className={cls(styles.box)}>
          {about && <Commits {...list} about={about} onAll={() => onAbout({ kind: 'all' })} onClose={() => onAbout(null)} />}
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}

type CommitsProps = Omit<Props, 'about' | 'onAbout' | 'trigger'> & { about: HistoryAbout; onAll: () => void; onClose: () => void }

function Commits({ slug, branch, about, query, onQuery, working, onOpenWorking, hrefOfWorking, selected, onAll, onClose, onOpen, hrefOf, onBrowse, hrefOfBrowsing }: CommitsProps) {
  const q = useDeferredValue(query.trim())
  const log = useInfiniteQuery({ ...logQuery(slug, about, q), placeholderData: keepPreviousData })
  // Something new shifts the pages after it, which can repeat an entry.
  const entries = useMemo(() => [...new Map(log.data?.pages.flatMap((page) => page.entries).map((entry) => [entry.id, entry])).values()], [log.data])
  const list = useRef<HTMLDivElement>(null)
  const open = (entry: LogEntry) => {
    onClose()
    onOpen(entry, names)
  }

  // Like a commit, it is listed when it matches: any search is for commits, and a file's or folder's history has only what changed it.
  const isAll = about.kind === 'all'
  const isAbout = (changed: string) => isAll || (about.kind === 'folder' ? changed.startsWith(`${about.path}/`) : changed === about.path)
  const names = log.data?.pages[0].names ?? []
  /** What a commit did to what the history is of, summed. */
  const linesOf = ({ files, lines, path: name }: LogCommit) => {
    // A commit that moves the file away can put another one in its place.
    const shown = name ? [files.find((file) => file.path === name) ?? files.find((file) => file.kind === 'renamed' && file.from === name)] : files.filter((file) => isAbout(file.path) || (file.kind === 'renamed' && isAbout(file.from)))
    const counts = shown.flatMap((file) => (file && lines[file.path]) ?? [])
    return { added: sum(counts.map((count) => count.added)), removed: sum(counts.map((count) => count.removed)) }
  }
  const top = working && !q && (isAll || [...uncommittedPaths(working.session), ...working.session.changes.flatMap((c) => (c.kind === 'renamed' ? c.from : []))].some(isAbout)) ? working : null
  // What is left out between the found ones would make the lines untrue.
  const graph = !q && isAll ? layOut(entries, top?.session.main_commit, log.hasNextPage) : undefined
  const lanes = Math.max(2, ...(graph?.rows.map((row) => Math.max(row.lane, ...row.above, ...row.below) + 1) ?? []))
  const width = laneX(lanes - 1) + 6
  const newest = graph && entries.find((entry) => entry.kind === 'commit' && !entry.aside)?.id
  const openWorking = () => {
    onClose()
    onOpenWorking(about.kind === 'file' ? about.path : undefined)
  }

  function workingRow(working: WorkingCopy) {
    const paths = uncommittedPaths(working.session)
    const title = paths.length > 0 ? 'Uncommitted changes' : 'No changes'
    return (
      <GridListItem
        id={WORKING_COPY}
        textValue={title}
        onAction={openWorking}
        className={(s) => cls(styles.row, s.isHovered && styles.hovered, s.isFocusVisible && shared.focusRow)}
      >
        <RowLink href={hrefOfWorking(about.kind === 'file' ? about.path : undefined)} styles={[shared.grow, styles.content]}>
          <svg aria-hidden width={width} height={30} fill="none" stroke="currentColor" strokeWidth={1.5} {...stylex.props(styles.graph, styles.working)}>
            {graph?.hasLine && <path d={`M${laneX(graph.start)} 19V30`} />}
            <circle cx={laneX(graph?.start ?? 0)} cy={15} r={4} />
          </svg>
          {paths.length > 0 ? <WorkingTitle slug={slug} working={working} /> : <span {...stylex.props(shared.grow, shared.truncate, styles.quiet)}>{title}</span>}
          {paths.length > 0 && isAll && <span {...stylex.props(styles.count)}>{paths.length === 1 ? '1 file' : `${paths.length} files`}</span>}
        </RowLink>
      </GridListItem>
    )
  }

  function row(entry: LogEntry, i: number) {
    const at = new Date(entry.time * 1000)
    const labels = entry.kind === 'commit' ? [...(entry.id === newest ? [branch] : []), ...entry.branches] : []
    return (
      <GridListItem
        key={entry.id}
        id={entry.id}
        textValue={entry.summary}
        onAction={() => open(entry)}
        className={(s) => cls(styles.row, s.isHovered && styles.hovered, entry.id === selected && styles.selected, s.isFocusVisible && shared.focusRow)}
      >
        {(s) => (
          <>
            <RowLink href={hrefOf(entry.id)} styles={[shared.grow, styles.content]}>
              <Graph entry={entry} row={graph?.rows[i]} width={width} />
              <span {...stylex.props(shared.grow, shared.truncate)}>{entry.summary}</span>
              {labels.map((name) => (
                <span key={name} title={name} {...stylex.props(styles.branch)}>
                  <GitBranch size={11} {...stylex.props(styles.icon)} />
                  <span {...stylex.props(shared.truncate)}>{name}</span>
                </span>
              ))}
            </RowLink>
            {entry.kind === 'commit' && (
              <span {...stylex.props(styles.browse, !s.isHovered && !s.isFocusVisible && !s.isFocusVisibleWithin && styles.away)}>
                <IconLink
                  label="Browse at this commit"
                  size="sm"
                  href={hrefOfBrowsing(entry.id)}
                  onFollow={() => {
                    onClose()
                    onBrowse(entry.id)
                  }}
                >
                  <FolderOpen size={14} />
                </IconLink>
              </span>
            )}
            <RowLink href={hrefOf(entry.id)} styles={[styles.content]}>
              {entry.kind === 'commit' && <LineCounts {...linesOf(entry)} />}
              <Avatar person={personOf(entry.author)} size={16} />
              <span title={`${entry.author.name}, ${dayName(at)} at ${timeOfDay(at)}`} {...stylex.props(styles.when)}>
                {shortTime(at)}
              </span>
            </RowLink>
          </>
        )}
      </GridListItem>
    )
  }

  function found() {
    if (log.isPending) {
      return (
        <div role="status" aria-label="Loading" {...stylex.props(styles.center)}>
          <Spinner />
        </div>
      )
    }
    if (log.isError) {
      return (
        <div {...stylex.props(styles.center)}>
          <EmptyState title="Couldn't load the history" action={<Button onPress={() => void log.refetch()}>Try again</Button>}>
            {log.error.message}
          </EmptyState>
        </div>
      )
    }
    if (entries.length === 0 && !top) {
      return (
        <div {...stylex.props(styles.center)}>
          <EmptyState title="Nothing matches">Try other words.</EmptyState>
        </div>
      )
    }
    return (
      <GridList ref={list} aria-label="Commits" className={cls(styles.list)}>
        {top && workingRow(top)}
        {entries.map(row)}
        {log.hasNextPage && (
          <GridListLoadMoreItem
            onLoadMore={() => {
              if (!log.isFetching) void log.fetchNextPage()
            }}
            isLoading={log.isFetchingNextPage}
            className={cls(styles.more)}
          >
            <Spinner />
          </GridListLoadMoreItem>
        )}
      </GridList>
    )
  }

  return (
    <>
      <SearchField
        aria-label="Find a commit"
        autoFocus
        value={query}
        onChange={onQuery}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') list.current?.querySelector<HTMLElement>('[role=row]')?.focus()
          else if (e.key === 'Enter' && top) openWorking()
          else if (e.key === 'Enter' && entries[0] && !log.isPlaceholderData) open(entries[0])
          // React Aria's own Escape would only empty the box.
          else if (e.key === 'Escape') onClose()
        }}
        className={cls(styles.search)}
      >
        <Search size={15} />
        {!isAll && (
          <span {...stylex.props(styles.only)}>
            <span title={about.path} {...stylex.props(shared.truncate)}>
              {about.path.split('/').at(-1)}
            </span>
            <IconButton slot={null} label="Show every commit" size="sm" onPress={onAll}>
              <X size={11} />
            </IconButton>
          </span>
        )}
        <Input placeholder="Find by words, person, file or commit" className={cls(styles.input)} />
      </SearchField>
      {found()}
    </>
  )
}

function shortTime(at: Date) {
  if (dayName(at) === 'Today') return timeOfDay(at)
  const isThisYear = at.getFullYear() === new Date().getFullYear()
  return at.toLocaleDateString(undefined, { month: 'short', day: isThisYear ? 'numeric' : undefined, year: isThisYear ? undefined : 'numeric' })
}
