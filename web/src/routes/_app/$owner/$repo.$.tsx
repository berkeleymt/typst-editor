import * as stylex from '@stylexjs/stylex'
import { type QueryClient, useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, redirect, useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { type ComponentProps, type MouseEvent, type ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import type * as Y from 'yjs'

import {
  deleteFile,
  duplicateFile,
  fileAtQuery,
  fileUrlAt,
  jumpToPage,
  jumpToSource,
  mainQuery,
  READING_INTERVAL,
  meQuery,
  type PagePlace,
  pdfUrl,
  prepareJumps,
  readFileNow,
  renamePath,
  rebase,
  request,
  saveSession,
  searchQuery,
  sessionQuery,
  type SourcePlace,
  startSession,
  usesQuery,
  workspaceQuery,
  writeFile,
} from '@/lib/api'
import { Entry, type OpenedFor } from '@/history/entry'
import { RestoreOpenFile } from '@/history/restore'
import { HistoryMenu } from '@/history/history-menu'
import { Loading } from '@/history/notes'
import { type Address, type AddressSearch, changesOf, type CommitId, fileIn, type FinishedId, isSameAddress, keyOf, locatedAt, readAddress, searchOf, type Show, type Words, writeAddress } from '@/lib/address'
import { type Command, isMac, useCommands } from '@/lib/commands'
import { rememberEditing, wasEditing } from '@/lib/editing'
import { type FileRef, idAt, isSameFile, locator, readFileRef, writeFileRef } from '@/lib/file-ids'
import { searchAgain } from '@/lib/found'
import { filesAtQuery, filesOf, type HistoryFilter, logEntryQuery } from '@/lib/history'
import { Jumps } from '@/lib/jumps'
import { leftovers } from '@/lib/leftovers'
import { endEditing, foldersKey, type Present, typedTextArrived } from '@/lib/live'
import { nameOf } from '@/lib/paths'
import { announceTyping } from '@/lib/quiet'
import { findByName, isValidPath, movedPath } from '@/lib/tree'
import { activeTab, allTabs, isSameTab, locatedTabs, type Tab, TabList } from '@/lib/tabs'
import { useStoredSwitch } from '@/lib/use-stored-switch'
import { DraftAhead } from '@/lib/use-drafted-description'
import { documentsAmong, usersOf } from '@/lib/uses'
import { updateLanguage } from '@/lsp/client'
import { IMAGE } from '@/lsp/files'
import { Preview } from '@/preview/preview'
import { filesWithErrors, marksOf, type Problem } from '@/preview/problems'
import { People } from '@/ui/avatar'
import { Button, IconButton, IconLink, IconToggle, LinkButton } from '@/ui/button'
import { Switch } from '@/ui/choice'
import { type DiffBufferHandle, goToLine } from '@/ui/diff-buffer'
import { ConfirmDialog } from '@/ui/dialog'
import { Banner, EmptyState, Spinner } from '@/ui/feedback'
import { FileTabs } from '@/ui/file-tabs'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { BarGroup, Frame, Where } from '@/ui/frame'
import { Collapse, Controls, Download, Expand, Eye, FileText, GitCommitHorizontal, History, Lock, MoreHorizontal, PanelLeft, PanelRight, Pencil, Pin, Search, Settings, TriangleAlert } from '@/ui/icons'
import { Menu, type MenuEntry } from '@/ui/menu'
import { Palette, type PaletteMode } from '@/ui/palette'
import { nextChange, previousChange, toggleAllChanges, toggleChangeAtCursor } from '@/ui/changes'
import { Pane, ResizeHandle } from '@/ui/pane'
import type { Person } from '@/ui/person'
import { Popover } from '@/ui/popover'
import { Problems, StatusBar, StatusButton, StatusItem, StatusSpace, SyncProblem, UsedBy, VimMode } from '@/ui/status-bar'
import { shared } from '@/ui/styles'
import { toast, toastError } from '@/ui/toast'
import { color, radius } from '@/ui/tokens.stylex'
import { BranchButton, CommitButton } from '@/workspace/branch-button'
import { ChangesPane, type Jump } from '@/workspace/changes-pane'
import { ChangesPanel, type CommitForm, emptyForm, keptBack } from '@/workspace/changes-panel'
import { Cursor } from '@/workspace/cursor'
import { useSession } from '@/workspace/held-session'
import { LeftoverTexts, useLeftovers } from '@/workspace/leftover-texts'
import { isRefusal, NoAccess } from '@/workspace/no-access'
import { useNoticeToasts } from '@/workspace/notices'
import { useOpenTabs } from '@/workspace/open-tabs'
import { useVersion } from '@/workspace/use-version'
import { SearchPane } from '@/workspace/search-pane'
import { CommittedSource, ImageView, isImage, LiveSource, type LiveSourceHandle, useKeptOpen, useLoadAhead } from '@/workspace/source'
import { ConflictBar, FolderBar } from '@/workspace/conflict-bar'
import type { Unsettled } from '@/lib/generated/Unsettled'
import { WorkspaceSettings } from '@/workspace/workspace-settings'

const styles = stylex.create({
  // In a very narrow preview, the way back to the source needs the room. The command palette has these too.
  roomy: { display: { default: 'contents', '@container (max-width: 170px)': 'none' } },
  pdf: { display: 'contents' },
  tabRow: { display: 'flex', height: 38, flexShrink: 0, backgroundColor: color.strip },
  tabActions: { display: 'flex', alignItems: 'center', gap: 2, paddingInline: 6, borderBottomWidth: 1, borderColor: color.line },
  source: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: color.panel },
  readOnly: { display: 'flex', alignItems: 'center', gap: 5, height: 30, paddingInline: 9, borderRadius: radius.control, backgroundColor: color.pressed, color: color.ink2, fontWeight: 500, whiteSpace: 'nowrap' },
  loading: { display: 'grid', placeItems: 'center', flexGrow: 1, color: color.ink3 },
})

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** The id of the tab that was showing at this step of the browser's history. */
    tab?: string
  }
}

/** What only counts on arriving at an address. */
type Visit = {
  /** The file to bring into view in the changes. */
  file?: string
  /** The list of changes to commit is open. */
  committing?: true
  /** The history to open on arriving: of a file, of a folder if it ends in a slash, or `/` for all of it. */
  history?: string
  /** Where in the file to put the cursor on arriving. */
  line?: number
  column?: number
}

// An id of only digits is read as a number.
const word = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '') || undefined
const flag = (value: unknown) => (value === undefined ? undefined : '')
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined)

/** Reads what a finished commit's tab needs. The page says what is wrong with it. */
async function loadCommit(client: QueryClient, slug: string, commit: FinishedId) {
  try {
    const entry = await client.ensureQueryData(logEntryQuery(slug, commit))
    if (entry.kind === 'commit') await client.ensureQueryData(filesAtQuery(slug, entry.id))
  } catch {}
}
function isCommitLoaded(client: QueryClient, slug: string, commit: FinishedId) {
  const entry = client.getQueryData(logEntryQuery(slug, commit).queryKey)
  return !!entry && (entry.kind !== 'commit' || !!client.getQueryData(filesAtQuery(slug, entry.id).queryKey))
}

export const Route = createFileRoute('/_app/$owner/$repo/$')({
  // The changes had their file in `changes` once, and the files at a commit had it in `at`.
  validateSearch: (search: Record<string, unknown>): AddressSearch & Visit => ({
    changes: flag(search.changes),
    search: word(search.search),
    case: flag(search.case),
    word: flag(search.word),
    commit: (word(search.commit) ?? word(search.at)) as FinishedId | undefined,
    file: word(search.file) ?? word(search.changes),
    committing: search.committing === true || undefined,
    history: word(search.history),
    line: count(search.line),
    column: count(search.column),
  }),
  // The start of a commit's id is enough to get here, but a tab has all of it.
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    if (!search.commit || search.commit.length === 40) return
    const entry = await queryClient.ensureQueryData(logEntryQuery(params.repo, search.commit)).catch(() => null)
    if (entry && entry.id !== search.commit) throw redirect({ to: '/$owner/$repo/$', params, search: { ...search, commit: entry.id as FinishedId }, replace: true })
  },
  loaderDeps: ({ search: { commit } }) => ({ commit }),
  // What is on screen stays until all of the next is here, so that it changes once.
  loader: async ({ context: { queryClient }, params: { repo: slug }, deps: { commit } }) => {
    const workspace = await queryClient.ensureQueryData(workspaceQuery(slug))
    const session = workspace.role !== 'view' ? workspace.sessions[0] : undefined
    const names = session && sessionQuery(slug, session.id)
    await Promise.all([
      names && wasEditing(slug) ? queryClient.ensureQueryData(names) : queryClient.ensureQueryData(mainQuery(slug)),
      // Reading works without it.
      names && queryClient.ensureQueryData(names).catch(() => undefined),
      commit && loadCommit(queryClient, slug, commit),
    ])
  },
  component: WorkspacePage,
  errorComponent: RefusedPage,
})

function saveAs(name: string, bytes: ArrayBuffer) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([bytes]))
  link.download = name
  link.click()
  // Some browsers read it only after the click.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}
const visitOf = ({ file, committing, history, line, column }: Visit): Visit => ({ file, committing, history, line, column })
const never = () => () => {}
const nobody: Present[] = []
const isAmong = (files: { path: string }[] | undefined) => (path: string | null | undefined): path is string => !!files?.some((file) => file.path === path)
function filtersOf(history: string): HistoryFilter[] {
  if (history === '/') return []
  return [history.endsWith('/') ? { kind: 'folder', path: history.slice(0, -1) } : { kind: 'file', path: history }]
}

function RefusedPage({ error }: { error: unknown }) {
  const { repo: slug } = Route.useParams()
  if (!isRefusal(error)) throw error
  return <NoAccess slug={slug} />
}

/** The workspace's files: the default branch, read only, until Edit joins the session everyone edits in. */
function WorkspacePage() {
  const { repo: slug } = Route.useParams()
  // Nothing that is open in one workspace carries over to another.
  return <Workspace key={slug} slug={slug} />
}

function Workspace({ slug }: { slug: string }) {
  const { owner, _splat } = Route.useParams()
  const search = Route.useSearch()
  const { committing: isCommitOpen = false, file: askedFile, history: askedHistory, line: askedLine, column: askedColumn = 1 } = search
  const router = useRouter()
  /** What the page's address links to. The tabs decide what is shown, and the address follows the active one. */
  const asked = readAddress(_splat || undefined, search)
  const [list] = useState(() => {
    const list = new TabList(slug)
    // An address with nothing in it leaves the tabs as they were.
    if (asked) list.arrive(router.history.location.state.tab, asked)
    return list
  })
  const { data: workspace, error: refused } = useSuspenseQuery(workspaceQuery(slug))
  const kept = useSyncExternalStore(list.subscribe, list.get)
  const canEdit = workspace.role !== 'view'
  const [isEditing, setIsEditing] = useState(() => wasEditing(slug))
  const openId = workspace.sessions[0]?.id
  const joinedId = (canEdit && isEditing && openId) || null
  // Also for only reading, as it knows which file is which when a name changes.
  const { data: named } = useQuery({ ...sessionQuery(slug, openId ?? ''), enabled: canEdit && !!openId, refetchInterval: joinedId ? false : READING_INTERVAL })
  const { data: main } = useQuery({ ...mainQuery(slug), enabled: !canEdit })
  const joined = joinedId ? named : undefined
  const locate = useMemo(() => locator(named, joinedId !== null), [named, joinedId])
  const tabs = useMemo(() => locatedTabs(kept, locate), [kept, locate])
  const active = activeTab(tabs)
  const activeAddress = active?.address ?? null
  /** The finished commit that the selected tab is about. */
  const openCommit = !activeAddress || activeAddress.commit === 'now' ? undefined : activeAddress.commit
  const { data: entry, error: unknown } = useQuery({ ...logEntryQuery(slug, openCommit ?? ''), enabled: !!openCommit })
  // A text that was replaced is no version of the workspace.
  const isReplaced = entry?.kind === 'saved'
  /** What the selected tab shows. The whole workspace is shown at its commit. */
  const address = useMemo(() => (activeAddress && isReplaced ? changesOf(activeAddress.commit) : activeAddress), [activeAddress, isReplaced])
  const browsed = isReplaced ? undefined : openCommit
  const commit: CommitId = browsed ?? 'now'
  const file = address?.show.kind === 'file' ? address.show.path : undefined
  /** What the jump list calls a tab: its file, if it is one. */
  const jumpKey = ({ commit, show }: Address) => (show.kind !== 'file' ? keyOf({ commit, show }) : commit === 'now' ? keyOfFile(show.path) : show.path)
  const keyOfFile = (path: string) => locate<FileRef>({ path }).id ?? path
  const areChangesOpen = address?.show.kind === 'changes'
  const isUncommittedOpen = areChangesOpen && !openCommit
  const navigate = useNavigate({ from: Route.fullPath })
  const queryClient = useQueryClient()
  const branch = workspace.default_branch
  const isCommitting = isCommitOpen && joinedId !== null
  // An older version is only read, but the session stays connected for when this comes back to it.
  const sessionId = browsed ? null : joinedId
  const { version, now, missing } = useVersion(slug, joinedId, browsed)
  const session = browsed ? undefined : joined
  const files = version?.files
  const at = version?.url

  const socket = useSession(joinedId)
  // The server drops the connection when someone's role is lowered, so ask for it again after one.
  useEffect(() => {
    if (!socket) return
    let away = false
    const unsubscribe = socket.subscribe(() => {
      const connection = socket.getConnection()
      if (connection === 'offline') away = true
      if (connection !== 'connected' || !away) return
      away = false
      void queryClient.invalidateQueries(workspaceQuery(slug))
    })
    return () => void unsubscribe()
  }, [socket, queryClient, slug])
  const connection = useSyncExternalStore(socket?.subscribe ?? never, () => socket?.connection ?? 'connecting')
  useNoticeToasts(workspace.repo, socket)
  const isUnsaved = useSyncExternalStore(socket?.subscribe ?? never, () => socket?.unsaved ?? false)

  const [cursor] = useState(() => new Cursor())
  const [jumps] = useState(() => new Jumps())
  const [goTo, setGoTo] = useState<{ tab: Tab; place: Omit<SourcePlace, 'path'> } | null>(() => (active && askedLine ? { tab: active, place: { line: askedLine, column: askedColumn } } : null))
  const [reveal, setReveal] = useState<PagePlace | null>(null)
  const [liveText, setLiveText] = useState<{ path: string; text: Y.Text } | null>(null)

  const [isTreeShown, setIsTreeShown] = useState(true)
  const [treeGoTo, setTreeGoTo] = useState<string | null>(null)
  const [treeWidth, setTreeWidth] = useState(232)
  const [previewWidth, setPreviewWidth] = useState(() => Math.max(320, Math.round(window.innerWidth * 0.38)))
  const [view, setView] = useState<'write' | 'split' | 'read'>('split')
  const [lastRevealed, setLastRevealed] = useState<string>()
  /** Makes room for the source if only the preview has any. */
  const showSource = () => setView((view) => (view === 'read' ? 'split' : view))
  const showPreview = () => setView((view) => (view === 'write' ? 'split' : view))
  /** Only the source's place can show anything but a file with pages. */
  const showSourceOf = (next: Address | null) => {
    if (next && !(next.show.kind === 'file' && next.show.path.endsWith('.typ'))) showSource()
  }
  /** What was open last as it is now. */
  const [lastNow, setLastNow] = useState<Address | null>(null)
  const [jumpedTo, setJump] = useState<Jump>(() => locate({ path: askedFile ?? '', isTab: !askedFile }))
  // Kept, as a new object is a new jump.
  const jump = locate(jumpedTo)
  if (jump !== jumpedTo) setJump(jump)
  /** What the history was filtered to when a commit was opened from it. */
  const [openedFor, setOpenedFor] = useState<OpenedFor | null>(() => (askedFile && openCommit ? { commit: openCommit, names: [askedFile] } : null))
  // Going back and a rename change what is open too.
  const [lastShown, setLastShown] = useState<Tab | null>(null)
  if (!isSameTab(active, lastShown)) {
    setLastShown(active)
    const left = lastShown?.address ?? null
    // A jump is for one visit to the changes, however they are left.
    if (isSameAddress(left, changesOf('now'))) setJump((jump) => ({ ...jump, isTab: true }))
    if (openedFor && isSameAddress(left, changesOf(openedFor.commit))) setOpenedFor({ ...openedFor, isTab: true })
    showSourceOf(address)
    if (address?.commit === 'now') setLastNow(address)
  }
  const [problems, setProblems] = useState<Problem[]>([])

  const [vim, setVim] = useStoredSwitch('typst-editor:vim')
  const [relative, setRelative] = useStoredSwitch('typst-editor:relative-numbers')
  const [vimMode, setVimMode] = useState('normal')

  const [palette, setPalette] = useState<PaletteMode | null>(null)
  function openPalette(mode: PaletteMode) {
    announceTyping()
    setPalette(mode)
  }
  // Kept here, so that closing the list doesn't lose what was typed.
  const [commitForm, setCommitForm] = useState<CommitForm>(emptyForm)
  const [isChangeOpen, setIsChangeOpen] = useState(false)
  /** The file whose conflicts are shown beside each other. */
  const [sideBySide, setSideBySide] = useState<string | null>(null)
  const [isShowingSettings, setIsShowingSettings] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  // Git keeps no empty folders, so one is only here until it has a file.
  const [newFolders, setNewFolders] = useState<string[]>([])

  const settled = useEffectEvent(() => {
    // A jump is for one visit.
    setGoTo((jump) => (isSameTab(jump?.tab ?? null, active) ? jump : null))
  })
  const activeKey = active && `${active.id} ${keyOf(active.address)}`
  // Before the screen is drawn, so that no editor starts at another one's jump.
  useLayoutEffect(() => settled(), [activeKey])

  const hrefTo = useCallback(
    (next: Address | null, visit: Visit = {}) => {
      const { path, search } = writeAddress(next)
      return router.buildLocation({ to: Route.fullPath, params: { owner, repo: slug, _splat: path }, search: { ...search, ...visit } }).href
    },
    [router, owner, slug],
  )
  /** Makes the page's address a link to what `tab` shows. */
  function writeStep(tab: Tab | null, visit: (old: Visit) => Visit, replace: boolean) {
    const { path, search } = writeAddress(tab?.address ?? null)
    void navigate({ params: (old) => ({ ...old, _splat: path }), search: (old) => ({ ...search, ...visit(old) }), state: { tab: tab?.id }, replace })
  }
  const turn = useRef(0)
  const hasVisited = useRef(false)
  /** Shows the tab that `pick` gives, once what is needed for it is here, so that the screen changes once. */
  function activate(commit: CommitId, pick: () => Tab | null, visit: Visit = {}, place?: Omit<SourcePlace, 'path'>) {
    const mine = ++turn.current
    const step = router.history.location.state.__TSR_index
    const then = () => {
      const before = list.active
      const tab = pick()
      if (tab && place) setGoTo({ tab, place })
      writeStep(tab, () => visit, !before || before.id === tab?.id)
    }
    if (commit === 'now' || isCommitLoaded(queryClient, slug, commit)) return then()
    // Unless something else was opened meanwhile, or the browser went elsewhere.
    void loadCommit(queryClient, slug, commit).then(() => mine === turn.current && step === router.history.location.state.__TSR_index && then())
  }
  const go = (next: Address | null, visit?: Visit, place?: Omit<SourcePlace, 'path'>) => activate(next?.commit ?? 'now', () => (next ? list.open(next) : list.select(null)), visit, place)

  // Back, Forward, a reload and links from elsewhere all come here. The steps written above show their tab already.
  const step = useRouterState({ select: (state) => state.resolvedLocation })
  function isStepShown() {
    const { location } = router.history
    return step?.state.__TSR_key === location.state.__TSR_key && step?.publicHref === location.href
  }
  const visitStep = useEffectEvent(() => {
    if (!isStepShown()) return
    const { tab: id } = router.history.location.state
    const isArriving = !hasVisited.current
    hasVisited.current = true
    if (isArriving && !asked) return void (list.active && writeStep(list.active, visitOf, true))
    if (id !== list.active?.id || !isSameAddress(asked, list.active?.address ?? null)) turn.current++
    const tab = list.visit(id, asked)
    // It got a tab, or its file has a new name since.
    if (tab && (tab.id !== id || !isSameAddress(tab.address, asked))) writeStep(tab, visitOf, true)
  })
  useEffect(() => visitStep(), [step])
  const hrefOfFile = useCallback((path: string, place?: { line: number; column: number }) => hrefTo(fileIn(commit, path), { line: place?.line, column: place?.column }), [hrefTo, commit])
  const hrefOfChanges = useCallback((path: string) => hrefTo(changesOf('now'), { file: path }), [hrefTo])

  function leaveFor(next: Address | null, tab: string | undefined): Visit {
    if (!next || next.commit === commit) jumps.leaveFor(next ? jumpKey(next) : undefined, tab)
    showSourceOf(next)
    // The list of changes can be what the address was for.
    return { committing: address ? undefined : isCommitOpen || undefined }
  }
  /** Shows something else: the passing tab goes to it, unless it has a tab. */
  function open(next: Address) {
    go(next, leaveFor(next, list.find(next)?.id))
  }
  function openTab(tab: Tab) {
    activate(tab.address.commit, () => list.select(tab.id), leaveFor(tab.address, tab.id))
  }
  /** Shows it in a tab of its own, even if it has one. */
  function openAnother(next: Address) {
    activate(next.commit, () => list.openAnother(next), leaveFor(next, undefined))
  }
  const unsendable = useLeftovers(slug)
  // Its tab shows it, and stays until it is dismissed: nothing else leads there once the file is gone.
  useEffect(() => unsendable.forEach(({ path, document }) => list.hold({ commit: 'now', show: { kind: 'file', ...locate<FileRef>({ path, id: document }) } })), [unsendable, list, tabs, locate])
  const show = (path: string) => open(fileIn(commit, path))
  const anyCase = (words: string) => ({ words, matchCase: false, wholeWord: false })
  const allMatchesOf = (words: string) => searchOf(commit, anyCase(words))
  /** For a link inside what is open, which stays. */
  function follow(next: Address) {
    if (active && !isSameAddress(next, address)) list.keep(active.id)
    open(next)
  }
  function openToStay(path: string) {
    const next = fileIn('now', path)
    list.hold(next)
    open(next)
  }
  function closeTabs(ids: string[]) {
    if (!list.active || !ids.includes(list.active.id)) return void list.close(ids)
    const next = list.without(ids)
    activate(next?.address.commit ?? 'now', () => list.close(ids), leaveFor(next?.address ?? null, next?.id))
  }
  /** Closes every tab with it. */
  const close = (closed: Address) => closeTabs(allTabs(list.get()).flatMap((tab) => (isSameAddress(tab.address, closed) ? tab.id : [])))
  /** For when the editor comes back: the cursor is then where it was. */
  function keepPlace() {
    if (active) setGoTo({ tab: active, place: cursor.get() })
  }
  function showChanges(path: string) {
    setHistoryFilters(null)
    open(changesOf('now'))
    setJump(locate({ path }))
  }
  /** Opens History at what isn't committed, also while only conflicts are left: what settles them is there too. */
  function openUncommittedList() {
    setHistoryFilters(null)
    setHistoryQuery('')
    setIsCommitting(true)
  }
  function closePanel() {
    setHistoryFilters(null)
    if (isCommitting) setIsCommitting(false)
  }
  function setIsCommitting(isOpen: boolean) {
    // The list shows what is saved, described without waiting. If this fails, the next autosave does it.
    if (isOpen && joinedId) void saveSession(slug, joinedId).catch(() => {})
    void navigate({ search: (old) => ({ ...old, committing: isOpen || undefined }), state: true, replace: true })
  }
  const [historyFilters, setHistoryFilters] = useState<HistoryFilter[] | null>(() => (askedHistory ? filtersOf(askedHistory) : null))
  const [historyQuery, setHistoryQuery] = useState('')
  function showHistory(filters: HistoryFilter[]) {
    setHistoryQuery('')
    setHistoryFilters(filters)
  }
  const isNow = isAmong(now?.files)
  /** What to show of the files as they are now: the first of what was open that is still there. */
  function atNow(): Address | null {
    const last = lastNow && locatedAt(lastNow, locate)
    if (!now) return file ? fileIn('now', file) : last
    const places = [file && fileIn('now', file), last, lastPreviewed && fileIn('now', lastPreviewed), fileIn('now', 'main.typ')]
    return places.find((place) => !!place && (place.show.kind !== 'file' || isNow(place.show.path))) || null
  }
  function backToNow() {
    go(atNow())
  }
  /** The open old file as it is now, unless it is gone. */
  const currentFile = browsed && isNow(file) ? fileIn('now', file) : null

  const has = isAmong(files)
  const exists = has(file)
  /** The open file, if it is there and isn't an image. */
  const textFile = exists && !isImage(file) ? file : undefined
  // Everyone else here, and the files they have open.
  const { data: me } = useSuspenseQuery(meQuery)
  const present = useSyncExternalStore(socket?.subscribe ?? never, () => socket?.getPeople() ?? nobody)
  const others = useMemo(() => present.filter((p) => p.id !== me?.id).map((p) => ({ id: p.id, name: p.name, avatar_url: p.avatar_url, paths: joined?.files.flatMap(({ id, path }) => (p.files.includes(id) ? path : [])) ?? [] })), [present, me, joined])
  const people = useMemo(() => {
    const byPath = new Map<string, Person[]>()
    for (const person of others) for (const path of person.paths) byPath.set(path, [...(byPath.get(path) ?? []), person])
    return byPath
  }, [others])
  const loadAhead = useLoadAhead(sessionId ? socket : null, (path) => version?.kind === 'reading' && void queryClient.prefetchQuery(fileAtQuery(slug, version.commit, path)))
  useKeptOpen(socket, sessionId && textFile ? joined && idAt(joined, textFile) : undefined, textFile)

  // The preview follows the open file unless it is kept on one. Beside an image or anything else without pages, it stays on the last document.
  const pinKey = `typst-editor:main:${slug}`
  const [pinned, setPinned] = useState(() => readFileRef(localStorage, pinKey))
  // One saved without an id gets it here, before the file has another name.
  const pinnedNow = pinned && locate(pinned)
  if (pinnedNow !== pinned) setPinned(pinnedNow)
  useEffect(() => writeFileRef(localStorage, pinKey, pinned), [pinKey, pinned])
  const lastKey = `typst-editor:previewed:${slug}`
  const [previewed, setPreviewed] = useState(() => readFileRef(sessionStorage, lastKey))
  const previewedNow = previewed && locate(previewed)
  if (previewedNow !== previewed) setPreviewed(previewedNow)
  const lastPreviewed = previewedNow?.path ?? null
  // Finished commits can have the name from before an uncommitted rename.
  const pinnedPath = [pinned?.path, pinned && locator(named, false)(pinned).path].find(has) ?? null
  const chosen = pinnedPath ?? ((exists && file.endsWith('.typ') && file) || null)
  if (chosen && chosen !== lastPreviewed) setPreviewed(locate({ path: chosen }))
  useEffect(() => writeFileRef(sessionStorage, lastKey, previewed), [lastKey, previewed])
  // Changes show pages even if none of those is there.
  const changed = (openCommit ? entry && filesOf(entry) : session?.changes) ?? []
  const elsewhere = areChangesOpen ? [...changed, ...(files ?? [])].map(({ path }) => path) : []
  const compiled = chosen ?? [lastPreviewed, 'main.typ', ...elsewhere].find((path) => path?.endsWith('.typ') && has(path)) ?? null
  const hasPages = compiled !== null
  const isPreviewShown = view !== 'write' && hasPages
  const isSourceShown = view !== 'read' || !hasPages
  const fileInEditor = isSourceShown ? textFile : undefined
  const areChangesMarked = areChangesOpen || (!!sessionId && !!fileInEditor)
  const lookedAt = areChangesOpen ? jump.path : isSourceShown ? file : compiled
  const shown = !openCommit && has(lookedAt) ? lookedAt : null
  // Arriving without a file opens the one in the preview. Closing every tab later leaves none open.
  const hasArrived = useRef(false)
  const arrive = useEffectEvent(() => {
    if (!address && compiled) show(compiled)
    // Said once: closing the history, or moving the cursor, has to last through a reload.
    else if (askedFile || askedHistory || askedLine) void navigate({ search: (old) => ({ ...old, file: undefined, history: undefined, line: undefined, column: undefined }), state: true, replace: true })
  })
  const isLoaded = files !== undefined
  useEffect(() => {
    if (!isLoaded || hasArrived.current) return
    hasArrived.current = true
    arrive()
  }, [isLoaded])
  const shownId = shown && joined ? (idAt(joined, shown) ?? null) : null
  useEffect(() => socket?.lookAt(shownId), [socket, shownId])
  const keeping = keptBack(joined, commitForm, isChangeOpen ? shownId : null).join()
  useEffect(() => socket?.keep(keeping ? keeping.split(',') : []), [socket, keeping])
  // The address and what is kept for after a reload have the names of now.
  const nameTabs = useEffectEvent(() => {
    const before = list.active
    list.locate(locate)
    const { active } = list
    // A step that is still loading stays: `visitStep` gives it the name of now.
    if (isStepShown() && before && active && hrefTo(before.address) !== hrefTo(active.address)) writeStep(active, visitOf, true)
  })
  useEffect(() => nameTabs(), [kept, locate])
  const { data: uses } = useQuery({ ...usesQuery(at ?? '', files ?? []), enabled: !!at && !!files })
  const users = useMemo(() => (uses && file ? usersOf(uses, file) : []), [uses, file])
  const previewable = useMemo(() => (uses && compiled ? documentsAmong(uses, usersOf(uses, compiled)).slice(0, 3) : []), [uses, compiled])
  const togglePin = () => setPinned(pinned || !compiled ? null : locate({ path: compiled }))

  // After every render: the server starts only once a Typst file is on screen,
  // and going to a definition needs the current `openAt`.
  useEffect(() => {
    if (sessionId && session) updateLanguage(slug, sessionId, { files: session.files, open: (place) => (active && list.keep(active.id), openAt(place)) })
  })

  function jumpTo(key: string, id: string | undefined) {
    const there = allTabs(tabs).filter(({ address }) => jumpKey(address) === key && (address.show.kind !== 'file' || address.commit === commit))
    const tab = there.find((tab) => tab.id === id) ?? there.find((tab) => tab.id === active?.id) ?? there[0]
    if (!tab || tab.address.show.kind === 'file') {
      showSource()
      // An earlier place in the same file would win over the one jumped to.
      setGoTo(null)
    }
    if (tab) {
      openTab(tab)
      return tab.id
    }
    // The key is the file's id, or its name if it has none.
    show(locate<FileRef>({ path: key, id: key }).path)
    return list.active?.id
  }
  // Before the editor of a new version takes over, so that the place in the old one is known.
  useLayoutEffect(() =>
    jumps.update({
      version: browsed,
      shown: address ? jumpKey(address) : undefined,
      tab: active?.id,
      keyOf: browsed ? (key) => key : keyOfFile,
      has: (key) => files?.some((f) => (browsed ? f.path : keyOfFile(f.path)) === key) || allTabs(tabs).some(({ address }) => jumpKey(address) === key),
      isOpen: (id) => allTabs(tabs).some((tab) => tab.id === id),
      open: jumpTo,
    }),
  )

  function switchTo(editing: boolean) {
    rememberEditing(slug, editing)
    setIsEditing(editing)
    // The same place as before, now that the editor is a new one.
    keepPlace()
  }
  /** The workspace as it is now, with the list of what isn't committed. */
  function openUncommitted(path?: string) {
    switchTo(true)
    go(path ? fileIn('now', path) : atNow(), { committing: true })
  }
  const edit = useMutation({
    mutationFn: async () => {
      const { id } = await startSession(slug)
      await Promise.all([queryClient.fetchQuery(sessionQuery(slug, id)), queryClient.invalidateQueries(workspaceQuery(slug))])
    },
    onSuccess: () => {
      switchTo(true)
      if (browsed) backToNow()
    },
    onError: (e) => toastError("Couldn't start editing", e),
  })

  const ended = useEffectEvent(async () => {
    switchTo(false)
    // Someone else may see something else everywhere.
    if (socket?.ended === 'someone-else') return queryClient.invalidateQueries()
    try {
      await queryClient.fetchQuery({ ...workspaceQuery(slug), retry: false })
    } catch {
      return
    }
    if (socket?.ended === 'discarded') toast({ tone: 'bad', title: 'Editing was closed', detail: `Someone discarded everything that was not committed. This is ${branch}.` })
  })
  useEffect(() => {
    if (connection === 'ended') void ended()
  }, [connection])

  const liveId = workspace.sessions[0]?.id
  const lowered = useEffectEvent((id: string) => {
    endEditing(id, 'read-only')
    const hasUnsent = leftovers.of(slug).length > 0
    if (!isEditing && !hasUnsent) return
    if (isEditing) switchTo(false)
    toast({
      tone: 'bad',
      title: 'You can only view this workspace now',
      detail: hasUnsent ? "Your last edits couldn't be sent. Copy them before you close this tab." : undefined,
    })
  })
  useEffect(() => {
    if (!canEdit && liveId) lowered(liveId)
  }, [canEdit, liveId])

  /** Runs a file operation, then reloads the tree. Gives what it made, or null if it didn't work. */
  async function change<T>(title: string, operation: (session: string) => Promise<T>): Promise<{ made: T } | null> {
    if (!sessionId) return null
    try {
      return { made: await operation(sessionId) }
    } catch (e) {
      toastError(title, e)
      return null
    } finally {
      await queryClient.invalidateQueries(sessionQuery(slug, sessionId))
    }
  }
  async function createFile(path: string) {
    if (!isValidPath(path)) return void toast({ tone: 'bad', title: `${path} can't be used as a name` })
    if (await change(`Couldn't create ${path}`, (id) => writeFile(slug, id, path, ''))) openToStay(path)
  }

  // The document that images can be put in.
  const typing = sessionId && fileInEditor?.endsWith('.typ') ? fileInEditor : null
  const openSource = useRef<LiveSourceHandle>(null)
  const editor = useRef<DiffBufferHandle>(null)
  function insertImages(paths: string[], into: string) {
    if (openSource.current?.path === into) openSource.current.insertImages(paths)
    else toast({ tone: 'bad', title: `Open ${into} to insert the image` })
  }

  const inFolder = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)
  async function rename(from: string, to: string) {
    const isEmptyFolder = !treeFiles.some((path) => inFolder(path, from))
    if (!isEmptyFolder && !(await change(`Couldn't rename ${from}`, (id) => renamePath(slug, id, from, to)))) return false
    setNewFolders((old) => old.map((path) => movedPath(path, from, to)))
    return true
  }
  function remove(path: string) {
    if (treeFiles.some((other) => inFolder(other, path))) setDeleting(path)
    else setNewFolders((old) => old.filter((other) => !inFolder(other, path)))
  }

  async function upload(dir: string, uploads: File[]) {
    const pathOf = ({ name }: File) => (dir ? `${dir}/${name}` : name)
    if (!(await change("Couldn't upload", (id) => Promise.all(uploads.map((file) => writeFile(slug, id, pathOf(file), file)))))) return
    const images = uploads.map(pathOf).filter((path) => IMAGE.test(path))
    toast({
      tone: 'ok',
      title: uploads.length === 1 ? `${uploads[0].name} uploaded` : `${uploads.length} files uploaded`,
      detail: dir ? `To the folder ${dir}` : 'Not in any folder',
      action: images.length > 0 && typing ? { label: `Insert in ${nameOf(typing)}`, run: () => insertImages(images, typing) } : undefined,
    })
  }

  async function duplicate(path: string) {
    const copy = await change(`Couldn't duplicate ${path}`, (id) => duplicateFile(slug, id, path))
    if (copy) openToStay(copy.made)
  }
  async function downloadFile(path: string) {
    if (!at) return
    try {
      const bytes = sessionId ? await readFileNow(slug, sessionId, path) : await (await request(fileUrlAt(at, path))).arrayBuffer()
      saveAs(nameOf(path), bytes)
    } catch (e) {
      toastError(`Couldn't download ${path}`, e)
    }
  }

  async function showInSource(place: PagePlace) {
    if (!compiled || !at) return
    const found = await jumpToSource(at, compiled, place)
    if (found) openAt(found)
  }
  function openAt(place: SourcePlace, at = commit) {
    setSideBySide(null)
    showSource()
    const next = fileIn(at, place.path)
    if (at === commit) jumps.leaveFor(jumpKey(next), list.find(next)?.id)
    const { line, column } = place
    if (active && isSameAddress(next, address)) setGoTo({ tab: active, place: { line, column } })
    else go(next, {}, { line, column })
  }
  const openProblem = ({ place }: Problem) => place && openAt(place)
  const hrefOfProblem = ({ place }: Problem) => place && hrefOfFile(place.path, place)
  function openUser(path: string) {
    // A pinned preview doesn't follow the file, which would stay out of sight.
    if (pinnedPath) showSource()
    show(path)
  }
  async function showInPreview() {
    if (!compiled || !file || !at) return
    showPreview()
    const found = await jumpToPage(at, compiled, { path: file, ...cursor.get() })
    if (found) setReveal(found)
  }
  const pdf = at && compiled ? pdfUrl(at, compiled) : undefined
  /** A tab that opens on the PDF by itself doesn't wait for what was just typed. */
  async function exportPdf() {
    if (!pdf) return
    // After the wait, the browser would block it.
    const tab = window.open('', '_blank')
    if (!tab) return
    tab.opener = null
    try {
      await typedTextArrived(pdf)
      tab.location.replace(pdf)
    } catch (e) {
      tab.close()
      toastError("Couldn't export the PDF", e)
    }
  }
  function exportOnceArrived(e: MouseEvent) {
    if (e.button === 2 || !socket?.unsaved) return
    e.preventDefault()
    void exportPdf()
  }

  const conflicts = joined?.conflicts ?? []
  const unsettled = joined?.unsettled ?? []
  /** A conflict takes the place of how the file changed. */
  const changes = useMemo(
    () =>
      new Map<string, ChangeKind>([
        ...(joined?.changes ?? []).map(({ path, kind }) => [path, kind] as const),
        ...[...(joined?.conflicts ?? []), ...(joined?.unsettled ?? [])].map(({ path }) => [path, 'conflict'] as const),
      ]),
    [joined],
  )
  const renames = useMemo(
    () => new Map(joined?.changes.flatMap((c) => (c.kind === 'renamed' ? [[c.path, c.from] as const] : []))),
    [joined],
  )
  // A deleted file stays in the tree, crossed out, until that is committed.
  const treeChanges = sessionId ? changes : undefined
  const treeFiles = useMemo(() => {
    const deleted = [...(treeChanges ?? [])].flatMap(([path, kind]) => (kind === 'deleted' ? path : []))
    return [...new Set([...(files ?? []).map((f) => f.path), ...deleted])]
  }, [files, treeChanges])
  const emptyFolders = useMemo(() => newFolders.filter((folder) => !treeFiles.some((path) => path.startsWith(`${folder}/`))), [newFolders, treeFiles])
  const changedCount = changes.size
  /** Nothing can be committed before a conflict is settled. */
  const clashCount = [...changes.values()].filter((kind) => kind === 'conflict').length
  const isStuck = clashCount > 0 && changedCount === clashCount
  /** A file here where main has a folder stays out of it: it has to be renamed. */
  const inFoldersPlace = conflicts.filter((conflict) => conflict.kind === 'sides' && conflict.theirs.kind === 'folder')
  const rebasable = conflicts.filter((conflict) => !inFoldersPlace.includes(conflict))
  const rebaseNow = useMutation({
    mutationFn: () => rebase(slug, joinedId!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['session', slug] })
      const first = queryClient.getQueryData(sessionQuery(slug, joinedId!).queryKey)?.unsettled[0]
      if (first) openConflict(first)
    },
    onError: (error) => {
      toast({ tone: 'bad', title: `Couldn't rebase onto ${branch}`, detail: error.message })
    },
  })
  const resolveLabel = rebasable.length > 0 ? `Rebase onto ${branch}` : clashCount === 1 ? 'Resolve conflict' : 'Resolve conflicts'
  function resolve() {
    closePanel()
    if (rebasable.length > 0) rebaseNow.mutate()
    else if (unsettled.length > 0) openConflict(unsettled[0])
    else if (inFoldersPlace.length > 0) openAt({ path: inFoldersPlace[0].path, line: 1, column: 1 }, 'now')
  }
  function openConflict(conflict: Unsettled) {
    switchTo(true)
    // There is nothing to open of a deleted file: its bar is there whatever is open of the files as they are now.
    if (conflict.kind === 'choice' && conflict.mine !== 'file') {
      showSource()
      if (browsed) go(atNow())
      return
    }
    openAt({ path: conflict.path, line: conflict.kind === 'markers' ? conflict.line : 1, column: 1 }, 'now')
  }
  // A deleted file has no tab to show its conflict in.
  const shownConflicts = unsettled.filter((conflict) => isUncommittedOpen || conflict.path === file || (conflict.kind === 'choice' && conflict.mine !== 'file'))

  const compared = sideBySide === file && !isUncommittedOpen ? unsettled.find((conflict) => conflict.path === file) : undefined
  const shownBeside = compared?.kind !== 'markers' ? null : compared.is_broken ? 'broken' : 'whole'

  function openByName(name: string, openIt: (next: Address) => void = open) {
    const path = findByName((files ?? []).map((f) => f.path), name, file)
    if (!path) return `No file named ${name}`
    openIt(fileIn(commit, path))
  }

  const togglePreview = () => setView(isPreviewShown ? 'write' : 'split')
  function goToInTree() {
    if (!file) return
    setIsTreeShown(true)
    setTreeGoTo(file)
  }

  const ownCommands: Command[] = [
    { id: 'open', title: 'Search files and text', shortcut: 'mod+p', ex: ['open', 'e', 'edit'], run: () => openPalette('files'), runWith: (name) => openByName(name) },
    { id: 'text', title: 'Search text in every file', shortcut: 'mod+shift+f', run: () => openPalette('text') },
    { id: 'commands', title: 'Show all commands', shortcut: 'mod+shift+p', run: () => openPalette('commands') },
    { id: 'edit', title: 'Edit', ex: ['edit'], enabled: canEdit && !joinedId, run: () => edit.mutate() },
    { id: 'commit', title: `Commit to ${branch}`, shortcut: 'mod+s', ex: ['commit', 'w'], enabled: joinedId !== null, run: openUncommittedList },
    { id: 'changes', title: 'Show what changed', shortcut: 'ctrl+shift+g', enabled: joinedId !== null, run: () => (isCommitting ? closePanel() : openUncommittedList()) },
    { id: 'resolve', title: resolveLabel, enabled: clashCount > 0, run: resolve },
    { id: 'history', title: 'Show history of this file', ex: ['history'], enabled: exists, run: () => file && showHistory([{ kind: 'file', path: file }]) },
    { id: 'all-history', title: 'Show history of the workspace', run: () => showHistory([]) },
    { id: 'now', title: 'Open current file', enabled: !!currentFile, run: () => go(currentFile) },
    { id: 'reveal', title: 'Show the cursor in the preview', shortcut: 'mod+enter', ex: ['preview'], enabled: !!compiled && exists && !isCommitting && palette !== 'files' && palette !== 'text', run: () => void showInPreview() },
    { id: 'preview', title: isPreviewShown ? 'Hide the preview' : 'Show the preview', shortcut: 'mod+alt+b', enabled: hasPages, run: togglePreview },
    { id: 'pdf', title: 'Export PDF', ex: ['pdf'], enabled: !!pdf, run: () => void exportPdf() },
    { id: 'pin', title: pinned ? 'Preview the open file' : `Keep previewing ${compiled}`, ex: ['pin'], enabled: !!compiled, run: togglePin },
    { id: 'files', title: isTreeShown ? 'Hide the files' : 'Show the files', shortcut: 'mod+b', run: () => setIsTreeShown(!isTreeShown) },
    { id: 'in-tree', title: 'Go to the open file in the file tree', shortcut: 'mod+shift+e', enabled: !!file && treeFiles.includes(file), run: goToInTree },
    // Away from macOS, Ctrl+- makes the page smaller.
    { id: 'back', title: 'Go back to where you were', shortcut: isMac ? 'ctrl+-' : 'mod+alt+-', run: () => jumps.go(-1) },
    { id: 'forward', title: 'Go forward again', shortcut: isMac ? 'ctrl+shift+-' : 'mod+alt+shift+-', run: () => jumps.go(1) },
    { id: 'line', title: 'Go to line', shortcut: 'ctrl+g', enabled: !!fileInEditor, run: () => (flushSync(() => setSideBySide(null)), editor.current?.run(goToLine)) },
    { id: 'change', title: 'Show or hide the change at the cursor', shortcut: "mod+'", enabled: areChangesMarked, run: () => editor.current?.run(toggleChangeAtCursor) },
    { id: 'every-change', title: 'Show or hide every change', shortcut: "mod+shift+'", enabled: areChangesMarked, run: () => editor.current?.run(toggleAllChanges) },
    { id: 'next-change', title: 'Go to the next change', shortcut: 'mod+f8', enabled: areChangesMarked, run: () => editor.current?.run(nextChange) },
    { id: 'previous-change', title: 'Go to the previous change', shortcut: 'mod+shift+f8', enabled: areChangesMarked, run: () => editor.current?.run(previousChange) },
    { id: 'close', title: 'Close this tab', ex: ['q', 'quit', 'wq', 'x'], enabled: !!active, run: () => active && closeTabs([active.id]) },
    { id: 'another', title: 'Open this in another tab', ex: ['tabedit', 'tabe', 'tabnew'], enabled: !!active, run: () => active && openAnother(active.address), runWith: (name) => openByName(name, openAnother) },
    { id: 'vim', title: vim ? 'Turn vim keys off' : 'Turn vim keys on', run: () => setVim(!vim) },
    { id: 'stop', title: 'Stop editing', enabled: !!joinedId, run: () => switchTo(false) },
  ]

  const moreEntries: MenuEntry[] = []
  if (joinedId) moreEntries.push({ label: 'Stop editing', icon: <Eye size={14} />, run: () => switchTo(false) })
  if (joinedId && workspace.role === 'admin') moreEntries.push('separator')
  if (workspace.role === 'admin') moreEntries.push({ label: 'Workspace settings…', icon: <Settings size={14} />, run: () => setIsShowingSettings(true) })

  const allMarks = useMemo(() => marksOf(problems), [problems])
  const marks = useMemo(() => allMarks.filter(({ path }) => path === file), [allMarks, file])
  const errorFiles = useMemo(() => filesWithErrors(problems), [problems])

  const activeId = active?.id
  const savedView = useMemo(() => (activeId ? list.savedView(activeId) : undefined), [list, activeId])
  const shownKey = address && jumpKey(address)
  const tabJumps = useMemo(() => (shownKey ? { list: jumps, key: shownKey, tab: activeId } : undefined), [jumps, shownKey, activeId])
  const editorOptions = {
    marks,
    jumps: tabJumps,
    vimKeys: vim,
    relativeNumbers: relative,
    goTo: goTo && isSameTab(goTo.tab, active) ? goTo.place : null,
    onCursor: cursor.set,
    onVimMode: setVimMode,
  }

  const whyReadOnly = browsed ? "Commits can't be edited" : canEdit ? 'Press Edit to make changes' : 'You can only view this workspace'
  function source() {
    if (!file || !savedView) {
      return (
        <EmptyState icon={<FileText size={20} />} title="No file open" action={<Button onPress={() => openPalette('files')}>Search files and text</Button>}>
          Pick one on the left.
        </EmptyState>
      )
    }
    if (!exists || !at) {
      const isDeleted = !browsed && changes.get(file) === 'deleted'
      return (
        <EmptyState icon={<FileText size={20} />} title={isDeleted ? 'This file was deleted' : 'No such file'}>
          {isDeleted ? `${file} goes from ${branch} when that is committed.` : browsed ? `${file} wasn't in this version.` : `${file} isn't in this workspace.`}
        </EmptyState>
      )
    }
    if (isImage(file)) return <ImageView key={file} at={version.url} path={file} />
    if (version.kind === 'reading') return <CommittedSource key={activeKey} {...editorOptions} savedView={savedView} blob={version.files.find((f) => f.path === file)!.blob} editor={editor} workspace={slug} commit={version.commit} path={file} readOnly={whyReadOnly} />
    return (
      socket && (
        <LiveSource
          // Its language server knows a file by its path.
          key={`${activeKey} ${file}`}
          {...editorOptions}
          savedView={savedView}
          editor={editor}
          handle={openSource}
          sideBySide={shownBeside}
          socket={socket}
          file={idAt(version.session, file)!}
          path={file}
          base={{ commit: version.session.base_commit, path: renames.get(file) ?? file }}
          onLiveText={setLiveText}
          onEdit={keepActive}
          onChangeOpen={setIsChangeOpen}
        />
      )
    )
  }

  const openTabs = useOpenTabs(slug, tabs, changes, hrefTo)
  const tabIn = (id: string) => allTabs(tabs).find((tab) => tab.id === id)!
  const keepActive = () => {
    if (list.active) list.keep(list.active.id)
  }
  // Elsewhere than on macOS, Alt has the tabs in Zed and VS Code too.
  const toTabs = openTabs.slice(0, 9).map(({ name, id }, i): Command => ({ id: `tab-${i + 1}`, title: `Go to tab ${i + 1}: ${name}`, shortcut: `${isMac ? 'ctrl' : 'alt'}+${i + 1}`, run: () => id !== activeId && openTab(tabIn(id)) }))
  const commands = [...ownCommands, ...toTabs]
  useCommands(commands)

  function searchPane(words: Words) {
    if (!version) return null
    return (
      <SearchPane
        slug={slug}
        words={words}
        version={version}
        socket={sessionId ? socket : null}
        readOnly={whyReadOnly}
        savedView={savedView!}
        marks={allMarks}
        vimKeys={vim}
        relativeNumbers={relative}
        jumps={tabJumps}
        onVimMode={setVimMode}
        onSearch={(next) => open(searchOf(commit, next))}
        onEdit={keepActive}
        onOpen={(path) => follow(fileIn(commit, path))}
        hrefOf={hrefOfFile}
        onLiveText={setLiveText}
        locate={locate}
      />
    )
  }

  const currentLink = currentFile && (
    <LinkButton size="sm" href={hrefTo(currentFile)} onFollow={() => go(currentFile)}>
      Open current file
    </LinkButton>
  )

  const commitPanel = {
    slug,
    branch,
    changes,
    renames,
    isSaving: isUnsaved,
    form: commitForm,
    onForm: setCommitForm,
    selected: isUncommittedOpen ? jump.path : null,
    onSelect: showChanges,
    hrefOf: hrefOfChanges,
    onResolve: resolve,
    resolveLabel,
    onCommitted: () => {
      close(changesOf('now'))
      setHistoryFilters(null)
      if (!isUncommittedOpen) setIsCommitting(false)
    },
    onHeld: openUncommittedList,
    onOpenAt: (path: string, line: number | null) => {
      openAt({ path, line: line ?? 1, column: 1 }, 'now')
      setHistoryFilters(null)
      if (isSameAddress(fileIn('now', path), address)) setIsCommitting(false)
    },
    hrefAt: (path: string, line: number | null) => hrefTo(fileIn('now', path), line ? { line, column: 1 } : {}),
  }

  function uncommittedPane() {
    if (!sessionId) {
      return (
        <EmptyState icon={<GitCommitHorizontal size={20} />} title="You aren't editing" action={canEdit && <Button isPending={edit.isPending} onPress={() => edit.mutate()}>Edit</Button>}>
          {canEdit ? 'Press Edit to see the uncommitted changes.' : 'You can only view this workspace.'}
        </EmptyState>
      )
    }
    return (
      session &&
      socket && (
        <ChangesPane
          key={activeId}
          editor={editor}
          slug={slug}
          session={session}
          socket={socket}
          jump={jump}
          commitPanel={commitPanel}
          savedView={savedView!}
          marks={allMarks}
          vimKeys={vim}
          relativeNumbers={relative}
          jumps={tabJumps}
          onVimMode={setVimMode}
          onEdit={keepActive}
          onOpen={(path) => follow(fileIn('now', path))}
          hrefOf={hrefOfFile}
          onLiveText={setLiveText}
        />
      )
    )
  }

  function commitPane() {
    if (unknown) return <EmptyState icon={<History size={20} />} title="Couldn't open this commit">{unknown.message}</EmptyState>
    if (!entry) return <Loading />
    return (
      <Entry
        key={activeId}
        editor={editor}
        slug={slug}
        entry={entry}
        openedFor={openedFor?.commit === openCommit ? openedFor : null}
        savedView={savedView!}
        vimKeys={vim}
        relativeNumbers={relative}
        onVimMode={setVimMode}
        onShowFile={(path) => showHistory([{ kind: 'file', path }])}
        onOpen={(path) => follow(fileIn(commit, path))}
        hrefOf={hrefOfFile}
        onOpenChanges={openUncommitted}
        onOpenConflict={openConflict}
      />
    )
  }

  /** The selected tab, with the one header that says which commit it is of. */
  function tabOf(show: Show | undefined): { header: ReactNode; body: ReactNode } {
    // The row of the commit is part of its changes.
    if (show?.kind === 'changes') return { header: null, body: openCommit ? commitPane() : uncommittedPane() }
    const header = browsed && (
      <Banner
        action={
          <>
            {show?.kind === 'file' && entry?.kind === 'commit' && !entry.aside && (
              <RestoreOpenFile key={`${browsed} ${show.path}`} slug={slug} entry={browsed} path={show.path} isDisabled={!exists} onOpenChanges={openUncommitted} onOpenConflict={openConflict} />
            )}
            {currentLink}
          </>
        }
      >
        {browsed.slice(0, 7)}
        {entry && `, ${entry.summary}`}
      </Banner>
    )
    return { header, body: show?.kind === 'search' ? searchPane(show) : source() }
  }
  const tab = tabOf(address?.show)

  const bar = (
    <>
      <BarGroup grow>
        <IconToggle plain label={isTreeShown ? 'Hide files' : 'Show files'} keys="mod+b" size="sm" isSelected={isTreeShown} onChange={setIsTreeShown}>
          <PanelLeft open={isTreeShown} size={15} />
        </IconToggle>
        <Where parents={[{ label: owner, link: { to: '/' } }]} here={workspace.name} />
      </BarGroup>
      <BarGroup>
        <IconButton label="Search files and text" keys="mod+p" size="sm" onPress={() => openPalette('files')}>
          <Search size={15} />
        </IconButton>
        <Popover
          label="Editor settings"
          content={
            <>
              <Switch isSelected={vim} onChange={setVim}>
                Vim keys
              </Switch>
              <Switch isSelected={relative} onChange={setRelative}>
                Relative line numbers
              </Switch>
            </>
          }
        >
          <IconButton label="Editor settings" size="sm">
            <Controls size={15} />
          </IconButton>
        </Popover>
        {moreEntries.length > 0 && (
          <Menu label="More" align="end" entries={moreEntries}>
            <IconButton label="More" size="sm">
              <MoreHorizontal size={15} />
            </IconButton>
          </Menu>
        )}
      </BarGroup>
      {others.length > 0 && <People people={others} />}
      <HistoryMenu
        slug={slug}
        branch={branch}
        head={named?.main_commit ?? main?.commit}
        trigger={
          browsed ? (
            <CommitButton commit={browsed} summary={entry?.summary} count={changedCount} />
          ) : (
            <BranchButton branch={branch} isSaved={!sessionId || (connection === 'connected' && !isUnsaved)} count={changedCount} />
          )
        }
        filters={historyFilters ?? (isCommitting ? [] : null)}
        onFilters={setHistoryFilters}
        onOpenChange={(isOpen) => {
          if (!isOpen) closePanel()
          else if (joined && changedCount > 0) openUncommittedList()
          else setHistoryFilters([])
        }}
        query={historyQuery}
        onQuery={setHistoryQuery}
        working={joined ? { session: joined, form: commitForm } : null}
        changes={
          joined && (changedCount > 0 || isUnsaved)
            ? (autoFocus) => (
                <ChangesPanel {...commitPanel} flush autoFocus={autoFocus} session={joined} />
              )
            : null
        }
        isCommitting={isCommitting}
        onCommitting={(isCommitting) => {
          // The panel stays open, with the filters it had.
          setHistoryFilters((filters) => filters ?? [])
          setIsCommitting(isCommitting)
        }}
        hrefOfWorking={hrefTo(atNow(), { committing: true })}
        selected={openCommit}
        onOpen={({ id }, names) => {
          setOpenedFor(names.length > 0 ? { commit: id as FinishedId, names } : null)
          open(changesOf(id as FinishedId))
        }}
        hrefOf={(id, path) => hrefTo(changesOf(id as FinishedId), { file: path })}
      />
      {isStuck && (
        <Button variant="primary" size="sm" onPress={resolve}>
          <TriangleAlert size={14} />
          {resolveLabel}
        </Button>
      )}
      {!joinedId && (
        <>
          <span {...stylex.props(styles.readOnly)}>
            <Lock size={13} />
            Read only
          </span>
          {canEdit && (
            <Button variant="primary" isPending={edit.isPending} onPress={() => edit.mutate()}>
              <Pencil size={15} />
              Edit
            </Button>
          )}
        </>
      )}
      <IconToggle plain label={isPreviewShown ? 'Hide preview' : 'Show preview'} keys="mod+alt+b" size="sm" isDisabled={!hasPages} isSelected={isPreviewShown} onChange={togglePreview}>
        <PanelRight open={isPreviewShown} size={15} />
      </IconToggle>
    </>
  )

  if (isRefusal(refused)) return <NoAccess slug={slug} />
  if (missing) {
    return (
      <EmptyState icon={<History size={20} />} title="Couldn't open that version" action={<LinkButton href={hrefTo(atNow())} onFollow={backToNow}>Open current files</LinkButton>}>
        {missing.message}
      </EmptyState>
    )
  }
  if (!version) {
    return (
      <Frame bar={bar}>
        <div {...stylex.props(styles.loading)}>
          <Spinner size={18} />
        </div>
      </Frame>
    )
  }

  return (
    <>
      <Frame
        islands
        bar={bar}
        side={
          isTreeShown && (
            <>
              <Pane raised width={treeWidth}>
                <FileTree
                  title="Files"
                  flush
                  bare
                  files={treeFiles}
                  selected={file}
                  goTo={treeGoTo}
                  onWent={() => setTreeGoTo(null)}
                  changes={treeChanges}
                  renames={renames}
                  errors={errorFiles}
                  people={people}
                  canEdit={sessionId !== null}
                  storageKey={foldersKey(slug)}
                  lastRevealed={lastRevealed}
                  onReveal={setLastRevealed}
                  onSelect={show}
                  hrefOf={hrefOfFile}
                  onPoint={(path) => loadAhead(has(path) ? { path, id: joined && idAt(joined, path) } : null)}
                  onKeep={(path) => {
                    const tab = list.find(fileIn(commit, path))
                    if (tab) list.keep(tab.id)
                  }}
                  onCreate={(path) => void createFile(path)}
                  emptyFolders={browsed ? undefined : emptyFolders}
                  onCreateFolder={(path) => setNewFolders((old) => [...old, path])}
                  onRename={rename}
                  onDuplicate={(path) => void duplicate(path)}
                  onDownload={(path) => void downloadFile(path)}
                  onHistory={(path, isFolder) => showHistory([{ kind: isFolder ? 'folder' : 'file', path }])}
                  onDelete={remove}
                  onUpload={(dir, uploads) => void upload(dir, uploads)}
                  insertImage={typing ? { name: nameOf(typing), run: (path) => insertImages([path], typing) } : undefined}
                />
              </Pane>
              <ResizeHandle label="Resize files" side="left" width={treeWidth} min={150} max={420} onResize={setTreeWidth} />
            </>
          )
        }
        status={
          <StatusBar roomy>
            {sessionId && (connection === 'offline' || connection === 'signed-out' || connection === 'updated') && <SyncProblem state={connection} />}
            {sessionId && connection === 'signed-out' && (
              <StatusItem isNewWindow href={`/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`}>Sign in</StatusItem>
            )}
            {connection === 'updated' && <StatusButton onPress={() => void socket?.reload()}>Reload</StatusButton>}
            {vim && ((address && !file) || textFile) && <VimMode mode={vimMode} />}
            <Problems problems={problems} file={file} onOpen={openProblem} hrefOf={hrefOfProblem} />
            <StatusSpace />
            {file && <UsedBy users={users} onOpen={openUser} hrefOf={hrefOfFile} />}
            {sessionId && textFile && <CursorPlace cursor={cursor} />}
          </StatusBar>
        }
      >
        {isSourceShown && (
          <Pane raised>
            <div {...stylex.props(styles.tabRow)}>
              <FileTabs tabs={openTabs} selected={activeId} onKeep={(id) => list.keep(id)} onSelect={(id) => openTab(tabIn(id))} onClose={(id) => closeTabs([id])} />
              <div {...stylex.props(styles.tabActions)}>
                <IconButton label="File history" size="sm" isDisabled={!exists} onPress={() => file && showHistory([{ kind: 'file', path: file }])}>
                  <History size={15} />
                </IconButton>
              </div>
            </div>
            {!browsed && <LeftoverTexts leftovers={unsendable.filter(({ path, document }) => address?.show.kind === 'file' && isSameFile(address.show, locate<FileRef>({ path, id: document })))} />}
            {tab.header}
            {session && (
              <>
                {rebasable.length > 0 && (
                  <Banner
                    tone="warn"
                    action={
                      // While nothing else can be done, it is the main button.
                      !isStuck && (
                        <Button size="sm" isPending={rebaseNow.isPending} onPress={resolve}>
                          {resolveLabel}
                        </Button>
                      )
                    }
                  >
                    {rebasable.length === 1 ? `${nameOf(rebasable[0].path)} has` : `${rebasable.length} files have`} conflicting changes on {branch}
                    {rebasable.length === 1 ? '' : `: ${rebasable.map(({ path }) => nameOf(path)).join(', ')}`}. Rebasing shows both versions in the text.
                  </Banner>
                )}
                {inFoldersPlace.map(({ path }) => <FolderBar key={path} slug={slug} session={session.id} branch={branch} path={path} />)}
                {shownConflicts.map((conflict) => (
                  <ConflictBar
                    key={conflict.path}
                    slug={slug}
                    session={session.id}
                    conflict={conflict}
                    isSideBySide={!!shownBeside && conflict.path === file}
                    onSideBySide={(isOn) => {
                      if (isOn && conflict.path !== file) openConflict(conflict)
                      setSideBySide(isOn ? conflict.path : null)
                    }}
                  />
                ))}
                {conflicts.length === 0 && unsettled.length > 0 && shownConflicts.length === 0 && (
                  <Banner
                    tone="warn"
                    action={
                      !isStuck && (
                        <Button size="sm" onPress={resolve}>
                          Resolve
                        </Button>
                      )
                    }
                  >
                    {unsettled.length === 1 ? `${nameOf(unsettled[0].path)} has a conflict` : `${unsettled.length} files have conflicts`}. Fix {unsettled.length === 1 ? 'it' : 'them'} before committing.
                  </Banner>
                )}
              </>
            )}
            <div {...stylex.props(styles.source)}>
              {tab.body}
            </div>
          </Pane>
        )}
        {hasPages && (
          <>
            {isPreviewShown && isSourceShown && <ResizeHandle label="Resize preview" side="right" width={previewWidth} min={260} max={1100} onResize={setPreviewWidth} />}
            <Pane raised width={isSourceShown ? previewWidth : undefined} hidden={!isPreviewShown}>
              <Preview
                filesUrl={`${version.url}/files`}
                version={sessionId ?? browsed ?? 'committed'}
                files={version.files}
                main={compiled ?? ''}
                at={browsed?.slice(0, 7)}
                live={sessionId ? liveText : null}
                onClickPage={(place) => void showInSource(place)}
                onEnterPages={() => void (compiled && prepareJumps(version.url, compiled))}
                reveal={reveal}
                onProblems={setProblems}
                whenEmpty={
                  compiled && previewable.length > 0 && (
                    <EmptyState
                      icon={<FileText size={20} />}
                      title={`${nameOf(compiled)} has no pages of its own`}
                      action={previewable.map((path) => (
                        <Button key={path} size="sm" onPress={() => setPinned(locate({ path }))}>
                          <Pin size={14} />
                          <span {...stylex.props(shared.truncate)}>Preview {path}</span>
                        </Button>
                      ))}
                    >
                      Keep the preview on a document that uses it to see your changes there.
                    </EmptyState>
                  )
                }
                open={file}
                onOpenProblem={openProblem}
                hrefOfProblem={hrefOfProblem}
                isAlone={!isSourceShown}
                canFix={!browsed}
                actions={
                  <>
                    <span {...stylex.props(styles.roomy)}>
                      <span onClickCapture={exportOnceArrived} onAuxClickCapture={exportOnceArrived} {...stylex.props(styles.pdf)}>
                        <IconLink label="Export PDF" size="sm" href={pdf} target="_blank" rel="noreferrer">
                          <Download size={15} />
                        </IconLink>
                      </span>
                      <IconToggle label="Keep previewing this file" size="sm" isSelected={!!pinned} onChange={togglePin}>
                        <Pin size={14} />
                      </IconToggle>
                    </span>
                    <IconButton label={view === 'read' ? 'Show the source again' : 'Show only the preview'} size="sm" onPress={() => setView(view === 'read' ? 'split' : 'read')}>
                      {view === 'read' ? <Collapse size={15} /> : <Expand size={15} />}
                    </IconButton>
                  </>
                }
              />
            </Pane>
          </>
        )}
      </Frame>

      <Finder
        at={at}
        mode={palette}
        files={version.files.map((f) => f.path)}
        commands={commands}
        onOpenFile={show}
        hrefOf={hrefOfFile}
        onOpenLine={(path, line, column) => openAt({ path, line, column })}
        onCreateFile={sessionId ? (path) => void createFile(path) : undefined}
        onShowAll={(typed) => {
          if (sessionId && commit === 'now') void searchAgain(queryClient, slug, sessionId, anyCase(typed))
          open(allMatchesOf(typed))
        }}
        hrefOfAll={(typed) => hrefTo(allMatchesOf(typed))}
        onClose={() => setPalette(null)}
      />
      <WorkspaceSettings workspace={workspace} isOpen={isShowingSettings} onOpenChange={setIsShowingSettings} />
      {joined && <DraftAhead slug={slug} session={joined} />}
      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(isOpen) => !isOpen && setDeleting(null)}
        title={`Delete ${nameOf(deleting ?? '')}?`}
        description={`It goes for everyone editing now, and from ${branch} when you commit.`}
        confirm="Delete file"
        onConfirm={async () => {
          if (deleting && (await change(`Couldn't delete ${deleting}`, (id) => deleteFile(slug, id, deleting)))) close(fileIn('now', deleting))
        }}
      />
    </>
  )
}

/** The palette with matching lines. Its own component, so that typing in it doesn't draw the whole screen again. */
function Finder({ at, ...palette }: { at: string | null | undefined } & Omit<ComponentProps<typeof Palette>, 'lines' | 'isSearching' | 'onType'>) {
  const [typed, setTyped] = useState('')
  const { data: hits, isFetching } = useQuery({ ...searchQuery(at ?? '', typed), enabled: !!at && palette.mode !== null && typed.trim().length > 1 })
  return <Palette {...palette} lines={hits} isSearching={isFetching} onType={setTyped} />
}

function CursorPlace({ cursor }: { cursor: Cursor }) {
  const { line, column } = useSyncExternalStore(cursor.subscribe, cursor.get)
  return (
    <StatusItem>
      Ln {line}, Col {column}
    </StatusItem>
  )
}
