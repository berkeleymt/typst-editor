import * as stylex from '@stylexjs/stylex'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type * as Y from 'yjs'

import type { Words } from '@/lib/address'
import { commitUrl, type SessionView, sessionUrl } from '@/lib/api'
import { type BufferFile, type FrozenText, type LiveText, liveTextOf } from '@/lib/diff-buffer'
import { around, type Shown, showAlso, showing, showMoreIn } from '@/lib/excerpts'
import { type Found, type FoundFile, foundQuery, foundTextQuery, MORE_MATCHES } from '@/lib/found'
import type { SessionSocket } from '@/lib/live'
import { matchesIn } from '@/lib/matches'
import type { Jumps } from '@/lib/jumps'
import type { FileMark } from '@/lib/marks'
import type { SavedView } from '@/lib/tabs'
import { isSameText } from '@/lib/view'
import { typstLanguages } from '@/lsp/client'
import { Button, IconButton, IconToggle, LinkButton } from '@/ui/button'
import { DiffBuffer, type DiffBufferHandle } from '@/ui/diff-buffer'
import { EmptyState, Spinner } from '@/ui/feedback'
import { SearchField, TextField } from '@/ui/field'
import { CaseSensitive, Refresh, Search, WholeWord } from '@/ui/icons'
import { shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, text } from '@/ui/tokens.stylex'
import { useKeptOpen, useLiveFile, useUser } from './source'
import type { Version } from './use-version'

const styles = stylex.create({
  bar: { display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, height: 44, paddingInline: 8, borderBottomWidth: 1, borderColor: color.line },
  words: { flexGrow: 1, minWidth: 120, marginRight: 4 },
  count: { flexShrink: 0, paddingInline: 8, color: color.ink3, fontSize: text.small, fontVariantNumeric: 'tabular-nums' },
  results: { flexGrow: 1, minHeight: 0 },
  more: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, height: 40, paddingInline: 12, borderTopWidth: 1, borderColor: color.line, color: color.ink2 },
  title: { flexGrow: 1, minWidth: 0, fontWeight: 500 },
  loading: { display: 'grid', placeItems: 'center', height: '100%', color: color.ink3 },
})

type Props = {
  slug: string
  words: Words
  version: Version
  /** Of the session that is being edited; null where files are only read. */
  socket: SessionSocket | null
  /** Answers someone who tries to type where files are only read. */
  readOnly: string
  savedView: SavedView
  /** What is wrong in any file. */
  marks: FileMark[]
  vimKeys: boolean
  relativeNumbers: boolean
  jumps?: { list: Jumps; key: string }
  onVimMode: (mode: string) => void
  onSearch: (words: Words) => void
  /** This person changed something here. */
  onEdit: () => void
  /** Opens a file by itself. */
  onOpen: (path: string) => void
  hrefOf: (path: string) => string
  /** Reports the live text of the file that was edited last, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
  /** Someone renamed a file that is shown here. */
  onMoved: (from: string, to: string) => void
}

const counted = (count: number, one: string, many: string) => `${count.toLocaleString('en')} ${count === 1 ? one : many}`

/** Every place with some words, as one text in the editor's place. */
export function SearchPane(props: Props) {
  const { version, socket, onSearch } = props
  const { words: typed, matchCase, wholeWord } = props.words
  const words = useMemo(() => ({ words: typed, matchCase, wholeWord }), [typed, matchCase, wholeWord])
  const base = version.kind === 'editing' ? version.session.base_commit : ''
  const query = foundQuery(version.url, base, words, socket)
  const { data: found, error, isFetching, refetch } = useQuery(query)
  const client = useQueryClient()
  const key = JSON.stringify(query.queryKey)
  const change = useCallback((next: (old: Found) => Found) => client.setQueryData(JSON.parse(key) as typeof query.queryKey, (old) => old && next(old)), [client, key])

  /** Looks through the files again first, for matches that were typed since. */
  const replaceAll = (replacing: string) =>
    change((old) => ({ replacing, limit: Infinity, files: old.files.map((file) => (file.shown ? { ...file, shown: { ...file.shown, count: 0 } } : file)) }))

  const total = found?.files.reduce((sum, { matches }) => sum + matches, 0) ?? 0
  // The first matches, up to the limit. All of a file includes those that were typed since.
  const files: Listed[] = []
  let left = found?.limit ?? 0
  for (const file of found?.files ?? []) {
    if (left <= 0) break
    files.push({ ...file, wanted: file.matches <= left ? Infinity : left })
    left -= file.matches
  }

  function results() {
    if (error) return <EmptyState icon={<Search size={20} />} title="Couldn't search" action={<Button onPress={() => void refetch()}>Try again</Button>}>{error.message}</EmptyState>
    if (!found) return <div {...stylex.props(styles.loading)}><Spinner size={20} /></div>
    if (found.files.length === 0) return <EmptyState icon={<Search size={20} />} title="No matches">Nothing here has “{words.words}”.</EmptyState>
    if (version.kind === 'reading') return <ReadResults key={key} {...props} words={words} files={files} commit={version.commit} change={change} />
    return socket && <LiveResults key={key} {...props} words={words} files={files} session={version.session} socket={socket} change={change} replacing={found.replacing} />
  }
  return (
    <>
      <Bar key={words.words} words={words} onSearch={(next) => (isSameWords(next, words) ? void refetch() : onSearch(next))}>
        <span role="status" {...stylex.props(styles.count)}>{found && `${counted(total, 'match', 'matches')} in ${counted(found.files.length, 'file', 'files')}`}</span>
        <IconButton label="Search again" size="sm" isPending={isFetching} onPress={() => void refetch()}>
          <Refresh size={14} />
        </IconButton>
      </Bar>
      {version.kind === 'editing' && <ReplaceBar isDisabled={!found?.files.length} isPending={found?.replacing !== undefined} onReplace={replaceAll} />}
      <div {...stylex.props(styles.results)}>{results()}</div>
      {found && total > found.limit && (
        <div {...stylex.props(styles.more)}>
          Showing the first {found.limit.toLocaleString('en')} matches
          <Button size="sm" onPress={() => change((old) => ({ ...old, limit: old.limit + MORE_MATCHES }))}>
            Show more
          </Button>
        </div>
      )}
    </>
  )
}

const isSameWords = (a: Words, b: Words) => a.words === b.words && a.matchCase === b.matchCase && a.wholeWord === b.wholeWord

function Bar({ words, onSearch, children }: { words: Words; onSearch: (words: Words) => void; children: ReactNode }) {
  const [typed, setTyped] = useState(words.words)
  const search = (options: Partial<Words> = {}) => onSearch({ ...words, words: typed.trim() || words.words, ...options })
  return (
    <div role="search" {...stylex.props(styles.bar)}>
      <div {...stylex.props(styles.words)}>
        <SearchField aria-label="Search text in every file" placeholder="Search text in every file" value={typed} onChange={setTyped} onSubmit={() => search()} />
      </div>
      <IconToggle label="Match case" size="sm" isSelected={words.matchCase} onChange={(matchCase) => search({ matchCase })}>
        <CaseSensitive size={15} />
      </IconToggle>
      <IconToggle label="Whole words only" size="sm" isSelected={words.wholeWord} onChange={(wholeWord) => search({ wholeWord })}>
        <WholeWord size={15} />
      </IconToggle>
      {children}
    </div>
  )
}

function ReplaceBar({ onReplace, ...button }: { isDisabled: boolean; isPending: boolean; onReplace: (insert: string) => void }) {
  const [insert, setInsert] = useState('')
  return (
    <div {...stylex.props(styles.bar)}>
      <div {...stylex.props(styles.words)}>
        <TextField aria-label="Replace with" placeholder="Replace with" value={insert} onChange={setInsert} />
      </div>
      <Button size="sm" {...button} onPress={() => onReplace(insert)}>
        Replace all
      </Button>
    </div>
  )
}

/** A file whose first `wanted` matches are shown. */
type Listed = FoundFile & { wanted: number }
type Change = (next: (old: Found) => Found) => void
type ResultsProps = Omit<Props, 'version' | 'onSearch' | 'socket'> & { files: Listed[]; change: Change }

function useLoaded<Now extends LiveText | FrozenText>(files: Listed[]) {
  const [loaded, setLoaded] = useState(new Map<string, BufferFile<Now>>())
  const paths = JSON.stringify(files.map(({ path }) => path))
  const shown = useMemo(() => (JSON.parse(paths) as string[]).map((path) => loaded.get(path) ?? loading(path)), [paths, loaded])
  const onLoaded = useCallback((file: BufferFile<Now>) => setLoaded((old) => new Map(old).set(file.path, file)), [])
  return { shown, onLoaded }
}
const loading = (path: string): BufferFile<never> => ({ path, kind: 'note', note: 'Loading…', isLoading: true })

type ExcerptedProps<Now extends LiveText | FrozenText> = {
  file: Listed
  words: Words
  /** Null if its text can't be shown, and undefined while it isn't here. */
  now: Now | null | undefined
  canEdit: boolean
  change: Change
  onLoaded: (file: BufferFile<Now>) => void
}

/** Finds what to show of a file; draws nothing itself. */
function Excerpted<Now extends LiveText | FrozenText>({ file: { path, shown, wanted }, words, now, canEdit, change, onLoaded }: ExcerptedProps<Now>) {
  const part = now && shown && isSameText(shown.part.id, now.id) ? (shown.part as Pick<Shown<Now>, 'id' | 'excerpts'>) : null
  const count = part ? shown!.count : 0
  useEffect(() => {
    if (!now || count >= wanted) return
    const source = now.text.toString()
    const parts = around(source, matchesIn(source, words).slice(0, wanted))
    const next = part ? showAlso<Now>({ ...now, ...part } as Shown<Now>, parts) : showing<Now>(now, parts)
    // Someone took out the last match just after it was found.
    if (!next) return change((old) => ({ ...old, files: old.files.filter((file) => file.path !== path) }))
    change((old) => ({ ...old, files: old.files.map((file) => (file.path === path ? { ...file, shown: { count: wanted, part: { id: next.id, excerpts: next.excerpts } as never } } : file)) }))
  }, [now, part, count, wanted, words, path, change])
  useEffect(() => {
    if (now === null) onLoaded({ path, kind: 'note', note: "This file can't be shown here." })
    else onLoaded(now && part ? ({ path, kind: 'same', canEdit, now: { ...now, ...part } } as BufferFile<Now>) : loading(path))
  }, [now, part, path, canEdit, onLoaded])
  return null
}

/** Shows more lines around a gap. */
const widen = (change: Change, files: BufferFile[]) => (path: string, gap: number, lines: number) => {
  const more = showMoreIn(files, path, gap, lines)
  if (!more) return
  const { id, excerpts } = more
  change((old) => ({ ...old, files: old.files.map((file) => (file.path === path && file.shown ? { ...file, shown: { ...file.shown, part: { id, excerpts } as typeof more } } : file)) }))
}

const headerWith = (hrefOf: Props['hrefOf'], onOpen: Props['onOpen']) => ({ path }: BufferFile) => (
  <>
    <span {...stylex.props(styles.title, shared.truncate)}>{path}</span>
    <LinkButton size="sm" variant="ghost" aria-label={`Open file ${path}`} href={hrefOf(path)} onFollow={() => onOpen(path)}>
      Open file
    </LinkButton>
  </>
)

function LiveResults({ slug, session, files, words, socket, change, savedView, marks, vimKeys, relativeNumbers, jumps, onVimMode, onEdit, onOpen, hrefOf, onLiveText, onMoved, replacing }: ResultsProps & { session: SessionView; socket: SessionSocket; replacing?: string }) {
  const user = useUser()
  const [language] = useState(() => typstLanguages(slug, session.id))
  const { shown, onLoaded } = useLoaded<LiveText | FrozenText>(files)
  const buffer = useRef<DiffBufferHandle>(null)
  /** The editor has every match, apart from those in files that can't be shown. */
  const areAllHere = shown.every((file, i) => {
    const { shown: part } = files[i]
    return file.kind === 'note' ? !file.isLoading : file.kind === 'same' && part?.count === Infinity && file.now.excerpts === part.part.excerpts
  })
  const stopReplacing = useCallback(() => change((old) => (old.replacing === undefined ? old : { ...old, replacing: undefined })), [change])
  const replace = useEffectEvent((insert: string) => {
    stopReplacing()
    const count = buffer.current?.replaceAll(insert) ?? 0
    const left = shown.flatMap(({ canEdit, path }) => (canEdit ? [] : path))
    toast({ tone: left.length > 0 ? 'bad' : 'ok', title: `Replaced ${counted(count, 'match', 'matches')}`, detail: left.length > 0 ? `Not in ${left.join(', ')}, which can't be changed here.` : undefined })
  })
  useEffect(() => {
    if (replacing !== undefined && areAllHere) replace(replacing)
  }, [replacing, areAllHere])
  // Another search was opened, or another tab.
  useEffect(() => stopReplacing, [stopReplacing])
  /** The files edited here, the last one at the end. */
  const [edited, setEdited] = useState<string[]>([])
  const last = shown.find(({ path }) => path === edited.at(-1))
  const text = last && liveTextOf(last)
  const lastPath = last?.path
  useEffect(() => {
    if (!text || !lastPath) return
    onLiveText({ path: lastPath, text })
    return () => onLiveText(null)
  }, [onLiveText, lastPath, text])
  const find = useCallback((line: string) => matchesIn(line, words), [words])
  return (
    <>
      {files.map((file) => (
        <LiveMatches key={file.path} slug={slug} session={session} file={file} words={words} socket={socket} isEdited={edited.includes(file.path)} change={change} onMoved={onMoved} onLoaded={onLoaded} />
      ))}
      <DiffBuffer
        handle={buffer}
        label="Search results"
        files={shown}
        savedView={savedView}
        marks={marks}
        user={user}
        language={language}
        vimKeys={vimKeys}
        relativeNumbers={relativeNumbers}
        jumps={jumps}
        find={find}
        onEdit={(paths) => {
          onEdit()
          setEdited((old) => (paths.length === 1 && old.at(-1) === paths[0] ? old : [...old.filter((path) => !paths.includes(path)), ...paths]))
        }}
        onVimMode={onVimMode}
        onShowMore={widen(change, shown)}
        header={headerWith(hrefOf, onOpen)}
      />
    </>
  )
}

type LiveMatchesProps = { slug: string; session: SessionView; file: Listed; words: Words; socket: SessionSocket; isEdited: boolean; change: Change; onMoved: Props['onMoved']; onLoaded: (file: BufferFile) => void }

/** Reads one file for the results; draws nothing itself. */
function LiveMatches({ slug, session, file, words, socket, isEdited, change, onMoved, onLoaded }: LiveMatchesProps) {
  const { path } = file
  // Undo still works after leaving and coming back.
  useKeptOpen(socket, isEdited ? path : undefined, onMoved)
  const { file: live, state } = useLiveFile(socket, path, (to) => onMoved(path, to))
  const text = state === 'ready' ? live?.text : null
  const awareness = state === 'ready' ? live?.awareness : null
  const document = state === 'ready' ? live?.document?.id : null
  const now = useMemo(() => (text && awareness && document ? { id: { document }, text, awareness } : undefined), [text, awareness, document])
  const common = { file, words, change, onLoaded }
  if (state !== 'gone') return <Excerpted<LiveText> {...common} now={now} canEdit />
  // Editing would save it as UTF-8.
  return <ReadMatches {...common} at={sessionUrl(slug, session.id)} id={{ path, blob: session.files.find((f) => f.path === path)?.blob ?? '' }} />
}

function ReadResults({ slug, files, words, commit, change, savedView, marks, vimKeys, relativeNumbers, jumps, onVimMode, onOpen, hrefOf, readOnly }: ResultsProps & { commit: string }) {
  const { shown, onLoaded } = useLoaded<FrozenText>(files)
  const find = useCallback((line: string) => matchesIn(line, words), [words])
  return (
    <>
      {files.map((file) => (
        <ReadMatches key={file.path} at={commitUrl(slug, commit)} id={{ path: file.path, commit }} file={file} words={words} change={change} onLoaded={onLoaded} />
      ))}
      <DiffBuffer label="Search results" files={shown} savedView={savedView} marks={marks} vimKeys={vimKeys} relativeNumbers={relativeNumbers} jumps={jumps} find={find} readOnly={readOnly} onVimMode={onVimMode} onShowMore={widen(change, shown)} header={headerWith(hrefOf, onOpen)} />
    </>
  )
}

type ReadMatchesProps = { at: string; id: FrozenText['id']; file: Listed; words: Words; change: Change; onLoaded: (file: BufferFile<FrozenText>) => void }

/** Reads one file for the results; draws nothing itself. */
function ReadMatches({ at, id, ...props }: ReadMatchesProps) {
  const { data: now, isError } = useQuery(foundTextQuery(at, id))
  return <Excerpted<FrozenText> {...props} now={isError ? null : now} canEdit={false} />
}
