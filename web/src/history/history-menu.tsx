import * as stylex from '@stylexjs/stylex'
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useDeferredValue, useMemo, useRef, useState } from 'react'
import { Dialog, DialogTrigger, GridList, GridListItem, GridListLoadMoreItem } from 'react-aria-components'

import type { SessionView } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { filesOf, type HistoryFilter, type LogEntry, logQuery, totalLines } from '@/lib/history'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Avatar } from '@/ui/avatar'
import { Button } from '@/ui/button'
import { EmptyState, Spinner } from '@/ui/feedback'
import { ChevronRight, GitBranch } from '@/ui/icons'
import { RowLink } from '@/ui/link'
import { Floating } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, radius, text } from '@/ui/tokens.stylex'
import { type CommitForm, picksOf } from '@/workspace/changes-panel'
import { LineCounts } from '@/ui/line-counts'
import { uncommittedPaths } from '@/workspace/use-file-change'
import { CommitFiles } from './commit-files'
import { type GraphRow, layOut } from './graph'
import { HistorySearch } from './history-search'
import { personOf } from './person'

/** Too little room for both sides, so only one of them shows. */
const narrow = '@media (max-width: 800px)'

const styles = stylex.create({
  box: { display: 'flex', width: { default: 900, [narrow]: 520 }, maxWidth: '92vw', height: 520, maxHeight: 'inherit', overflow: 'hidden', borderRadius: radius.float, outline: 'none' },
  side: { display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 0 },
  detail: { display: 'flex', flexDirection: 'column', width: { default: 'min(380px, 42%)', [narrow]: '100%' }, flexShrink: 0, minHeight: 0, overflowY: 'auto', borderInlineStartWidth: { default: 1, [narrow]: 0 }, borderColor: color.line },
  /** The side that isn't shown when there is room for one. */
  behind: { display: { default: 'flex', [narrow]: 'none' } },
  back: { display: { default: 'none', [narrow]: 'flex' }, flexShrink: 0, padding: 6, borderBottomWidth: 1, borderColor: color.line },
  backIcon: { rotate: '180deg' },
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
  const { picked } = picksOf(session, renames, form)
  const typed = firstLine(form.typed)
  const { text } = useDraftedDescription({ slug, session, paths: typed ? [] : picked })
  return { typed, draft: firstLine(text) }
}

type LogCommit = Extract<LogEntry, { kind: 'commit' }>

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
  filters: HistoryFilter[] | null
  onFilters: (filters: HistoryFilter[]) => void
  onOpenChange: (isOpen: boolean) => void
  query: string
  onQuery: (query: string) => void
  /** Listed above the commits. Null while not editing. */
  working: WorkingCopy | null
  /** The files and message of the next commit. Null while there is nothing to commit. */
  changes: ((autoFocus: boolean) => ReactNode) | null
  /** Whether `changes` is what the list shows the files of. */
  isCommitting: boolean
  onCommitting: (isCommitting: boolean) => void
  hrefOfWorking: string
  /** The entry open in a tab. */
  selected?: string
  /** `paths` are the files to show first. */
  onOpen: (entry: LogEntry, paths: string[]) => void
  hrefOf: (id: string, path?: string) => string
}

/** The commits, and beside them the files of one of them or of the next one. */
export function HistoryMenu({ filters, onOpenChange, trigger, ...list }: Props) {
  return (
    <DialogTrigger isOpen={filters !== null} onOpenChange={onOpenChange}>
      {trigger}
      <Floating placement="bottom end">
        <Dialog aria-label="History" className={cls(styles.box)}>
          {filters && <Commits {...list} filters={filters} onClose={() => onOpenChange(false)} />}
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}

type CommitsProps = Omit<Props, 'filters' | 'onOpenChange' | 'trigger'> & { filters: HistoryFilter[]; onClose: () => void }

function Commits({ slug, branch, filters, onFilters, query, onQuery, working, changes, isCommitting, onCommitting, hrefOfWorking, selected, onClose, onOpen, hrefOf }: CommitsProps) {
  const [words, setWords] = useState(query)
  const q = useDeferredValue(words.trim())
  const log = useInfiniteQuery({ ...logQuery(slug, filters, q), placeholderData: keepPreviousData })
  // Something new shifts the pages after it, which can repeat an entry.
  const entries = useMemo(() => [...new Map(log.data?.pages.flatMap((page) => page.entries).map((entry) => [entry.id, entry])).values()], [log.data])
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  /** The entry whose files are shown, until then the one open in a tab or the newest. */
  const [chosen, setChosen] = useState<string | null>(null)
  // Someone who searched is still typing there when the search is cleared.
  const [hasSearched, setHasSearched] = useState(false)
  const [isDetailShown, setIsDetailShown] = useState(isCommitting)
  const open = (entry: LogEntry, path?: string) => {
    onClose()
    onOpen(entry, path ? [path] : places.length > 0 ? filesAbout(entry).map((file) => file.path) : [])
  }
  const choose = (entry: LogEntry) => {
    setChosen(entry.id)
    setIsDetailShown(true)
    if (isCommitting) onCommitting(false)
  }
  const chooseWorking = () => {
    if (!changes) return
    setHasSearched(false)
    setIsDetailShown(true)
    onCommitting(true)
  }

  // Like a commit, it is listed when it matches: any search is for commits, as is someone's work, and a file's or folder's history has only what changed it.
  const isAll = filters.length === 0
  const places = filters.filter((filter) => filter.kind !== 'person')
  const isAbout = (changed: string) => places.length === 0 || places.some(({ kind, path }) => (kind === 'folder' ? changed.startsWith(`${path}/`) : changed === path))
  const names = log.data?.pages[0].names ?? []
  /** The files of an entry that the history is of. */
  const filesAbout = (entry: LogEntry) => {
    const files = filesOf(entry)
    if (places.length === 0) return files
    // A name from another time can be another file's here, so a commit says which it had.
    const paths = entry.kind === 'commit' ? entry.paths : names
    // A commit that moves the file away can put another one in its place.
    const followed = paths.map((name) => files.find((file) => file.path === name) ?? files.find((file) => file.kind === 'renamed' && file.from === name))
    const folders = places.filter((place) => place.kind === 'folder')
    const isInside = (path: string) => folders.some((folder) => path.startsWith(`${folder.path}/`))
    return files.filter((file) => followed.includes(file) || isInside(file.path) || (file.kind === 'renamed' && isInside(file.from)))
  }
  const linesOf = (entry: LogCommit) => totalLines(filesAbout(entry).flatMap((file) => entry.lines[file.path] ?? []))
  const top = working && !q && places.length === filters.length && (isAll || [...uncommittedPaths(working.session), ...working.session.changes.flatMap((c) => (c.kind === 'renamed' ? c.from : []))].some(isAbout)) ? working : null
  // What is left out between the found ones would make the lines untrue.
  const graph = !q && isAll ? layOut(entries, top?.session.main_commit, log.hasNextPage) : undefined
  const lanes = Math.max(2, ...(graph?.rows.map((row) => Math.max(row.lane, ...row.above, ...row.below) + 1) ?? []))
  const width = laneX(lanes - 1) + 6
  const newest = graph && entries.find((entry) => entry.kind === 'commit' && !entry.aside)?.id
  const isWorkingShown = isCommitting && !!top && !!changes
  const shown = isWorkingShown ? undefined : (entries.find((entry) => entry.id === chosen) ?? entries.find((entry) => entry.id === selected) ?? entries[0])

  function workingRow(working: WorkingCopy) {
    const paths = uncommittedPaths(working.session)
    const title = paths.length > 0 ? 'Uncommitted changes' : 'No changes'
    return (
      <GridListItem
        id={WORKING_COPY}
        textValue={title}
        onAction={chooseWorking}
        className={(s) => cls(styles.row, s.isHovered && !!changes && styles.hovered, isWorkingShown && styles.selected, s.isFocusVisible && shared.focusRow)}
      >
        <RowLink href={hrefOfWorking} styles={[shared.grow, styles.content]}>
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
        onAction={() => choose(entry)}
        className={(s) => cls(styles.row, s.isHovered && styles.hovered, entry.id === shown?.id && styles.selected, s.isFocusVisible && shared.focusRow)}
      >
        <RowLink href={hrefOf(entry.id)} styles={[shared.grow, styles.content]}>
          <Graph entry={entry} row={graph?.rows[i]} width={width} />
          <span {...stylex.props(shared.grow, shared.truncate)}>{entry.summary}</span>
          {labels.map((name) => (
            <span key={name} title={name} {...stylex.props(styles.branch)}>
              <GitBranch size={11} {...stylex.props(styles.icon)} />
              <span {...stylex.props(shared.truncate)}>{name}</span>
            </span>
          ))}
          {entry.kind === 'commit' && <LineCounts {...linesOf(entry)} />}
          <Avatar person={personOf(entry.author)} size={16} />
          <span title={`${entry.author.name}, ${dayName(at)} at ${timeOfDay(at)}`} {...stylex.props(styles.when)}>
            {shortTime(at)}
          </span>
        </RowLink>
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
      <div {...stylex.props(styles.side, isDetailShown && styles.behind)}>
        <HistorySearch
          slug={slug}
          input={input}
          autoFocus={!isWorkingShown}
          filters={filters}
          onFilters={(filters) => {
            setHasSearched(true)
            onFilters(filters)
          }}
          query={query}
          onQuery={(query) => {
            setHasSearched(true)
            onQuery(query)
          }}
          onWords={setWords}
          onArrowDown={() => list.current?.querySelector<HTMLElement>('[role=row]')?.focus()}
          onEnter={() => {
            if (isWorkingShown) chooseWorking()
            else if (shown && !log.isPlaceholderData) open(shown)
          }}
          onClose={onClose}
        >
          {found()}
        </HistorySearch>
      </div>
      {/* A checkbox keeps the keys pressed on it to itself, Escape too. */}
      <div role="group" aria-label={isWorkingShown ? 'Changes' : 'Commit'} onKeyDownCapture={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && onClose()} {...stylex.props(styles.detail, !isDetailShown && styles.behind)}>
        <div {...stylex.props(styles.back)}>
          <Button size="sm" variant="ghost" onPress={() => setIsDetailShown(false)}>
            <ChevronRight size={14} {...stylex.props(styles.backIcon)} />
            History
          </Button>
        </div>
        {isWorkingShown ? changes(!hasSearched) : shown && <CommitFiles key={shown.id} entry={shown} hrefOf={(path) => hrefOf(shown.id, path)} onOpen={(path) => open(shown, path)} />}
      </div>
    </>
  )
}

function shortTime(at: Date) {
  if (dayName(at) === 'Today') return timeOfDay(at)
  const isThisYear = at.getFullYear() === new Date().getFullYear()
  return at.toLocaleDateString(undefined, { month: 'short', day: isThisYear ? 'numeric' : undefined, year: isThisYear ? undefined : 'numeric' })
}
