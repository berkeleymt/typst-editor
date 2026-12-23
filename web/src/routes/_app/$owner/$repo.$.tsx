import { gotoLine } from '@codemirror/search'
import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueries, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, redirect, useNavigate, useRouter } from '@tanstack/react-router'
import { type ComponentProps, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as Y from 'yjs'

import {
  commitUrl,
  deleteFile,
  duplicateFile,
  fileAtQuery,
  filesAtUrl,
  fileUrlAt,
  jumpToPage,
  jumpToSource,
  mainQuery,
  meQuery,
  type PagePlace,
  pdfUrl,
  prepareJumps,
  readFileNow,
  renamePath,
  request,
  saveSession,
  searchQuery,
  sessionQuery,
  sessionUrl,
  type SourcePlace,
  startSession,
  usesQuery,
  workspaceQuery,
  writeFile,
} from '@/lib/api'
import { Entry } from '@/history/entry'
import { HistoryMenu } from '@/history/history-menu'
import { Loading } from '@/history/notes'
import { useCommit } from '@/history/use-commit'
import { type Command, isMac, useCommands } from '@/lib/commands'
import { rememberEditing, wasEditing } from '@/lib/editing'
import { filesAtQuery, type HistoryAbout, logEntryQuery } from '@/lib/history'
import { Jumps } from '@/lib/jumps'
import { foldersKey, hasUnsentEdits, keepUnsentTexts, type Present } from '@/lib/live'
import { announceTyping } from '@/lib/quiet'
import { findByName, isValidPath, movedPath } from '@/lib/tree'
import { useStoredSwitch } from '@/lib/use-stored-switch'
import { DraftAhead } from '@/lib/use-drafted-description'
import { documentsAmong, usersOf } from '@/lib/uses'
import { updateLanguage } from '@/lsp/client'
import { IMAGE } from '@/lsp/files'
import { Preview } from '@/preview/preview'
import { filesWithErrors, marksIn, type Problem } from '@/preview/problems'
import { People } from '@/ui/avatar'
import { Button, IconButton, IconLink, IconToggle, LinkButton } from '@/ui/button'
import { Switch } from '@/ui/choice'
import type { EditorHandle } from '@/ui/code-editor'
import { ConfirmDialog } from '@/ui/dialog'
import { Banner, EmptyState, Spinner } from '@/ui/feedback'
import { type ExtraTab, FileTabs } from '@/ui/file-tabs'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { BarGroup, Frame, Where } from '@/ui/frame'
import { Collapse, Controls, Download, Expand, Eye, FileText, GitCommitHorizontal, History, Lock, MoreHorizontal, PanelLeft, PanelRight, Pencil, Pin, Search, Settings, TriangleAlert } from '@/ui/icons'
import { Menu, type MenuEntry } from '@/ui/menu'
import { Palette, type PaletteMode } from '@/ui/palette'
import { nextChange, previousChange, toggleAllChanges, toggleChangeAtCursor } from '@/ui/open-change'
import { Pane, ResizeHandle } from '@/ui/pane'
import type { Person } from '@/ui/person'
import { Popover } from '@/ui/popover'
import { Problems, StatusBar, StatusItem, StatusSpace, SyncProblem, UsedBy, VimMode } from '@/ui/status-bar'
import { shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, radius } from '../../../ui/tokens.stylex'
import { BranchButton, CommitButton } from '@/workspace/branch-button'
import { ChangesPane, type Jump } from '@/workspace/changes-pane'
import { ChangesMenu, type CommitForm, emptyForm } from '@/workspace/changes-panel'
import { Cursor } from '@/workspace/cursor'
import { useSession } from '@/workspace/held-session'
import { KeptTextsBanner } from '@/workspace/kept-texts'
import { isRefusal, NoAccess } from '@/workspace/no-access'
import { useNoticeToasts } from '@/workspace/notices'
import { CommittedSource, ImageView, FollowRename, isImage, LiveSource, type LiveSourceHandle, useKeptOpen, useLoadAhead } from '@/workspace/source'
import { ResolveDialog } from '@/workspace/resolve-dialog'
import { useFileTabs } from '@/workspace/use-file-tabs'
import { WorkspaceSettings } from '@/workspace/workspace-settings'

const styles = stylex.create({
  // In a very narrow preview, the way back to the source needs the room. The command palette has these too.
  roomy: { display: { default: 'contents', '@container (max-width: 170px)': 'none' } },
  tabRow: { display: 'flex', height: 38, flexShrink: 0, backgroundColor: color.strip },
  tabActions: { display: 'flex', alignItems: 'center', gap: 2, paddingInline: 6, borderBottomWidth: 1, borderColor: color.line },
  source: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: color.panel },
  readOnly: { display: 'flex', alignItems: 'center', gap: 5, height: 30, paddingInline: 9, borderRadius: radius.control, backgroundColor: color.pressed, color: color.ink2, fontWeight: 500, whiteSpace: 'nowrap' },
  settings: { display: 'flex', flexDirection: 'column', gap: 10 },
  loading: { display: 'grid', placeItems: 'center', flexGrow: 1, color: color.ink3 },
})

type Search = {
  /** The file the changes are open at; not there while they are closed. */
  changes?: string
  /** The commit or saved text open in a tab. */
  commit?: string
  /** The commit that the whole workspace is shown at, instead of as it is now. */
  at?: string
  /** The list of changes to commit is open. */
  committing?: true
  /** The history to open on arriving: of a file, of a folder if it ends in a slash, or `/` for all of it. */
  history?: string
  /** Where in the file to put the cursor on arriving. */
  line?: number
  column?: number
}

const word = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined)

export const Route = createFileRoute('/_app/$owner/$repo/$')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    changes: word(search.changes),
    commit: word(search.commit),
    at: word(search.at),
    committing: search.committing === true || undefined,
    history: word(search.history),
    line: count(search.line),
    column: count(search.column),
  }),
  // The start of a commit's id is enough to get here, but everything after goes by the whole id.
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    const wholeId = async (id: string | undefined) => {
      if (!id || !/^[0-9a-f]{1,39}$/.test(id)) return id
      const entry = await queryClient.ensureQueryData(logEntryQuery(params.repo, id)).catch(() => null)
      return entry?.id ?? id
    }
    const [commit, at] = await Promise.all([wholeId(search.commit), wholeId(search.at)])
    if (commit !== search.commit || at !== search.at) throw redirect({ to: '/$owner/$repo/$', params, search: { ...search, commit, at }, replace: true })
  },
  loader: async ({ context: { queryClient }, params: { repo: slug } }) => {
    const workspace = await queryClient.ensureQueryData(workspaceQuery(slug))
    const session = wasEditing(slug) && workspace.role !== 'view' ? workspace.sessions[0] : undefined
    await (session ? queryClient.ensureQueryData(sessionQuery(slug, session.id)) : queryClient.ensureQueryData(mainQuery(slug)))
  },
  component: WorkspacePage,
  errorComponent: RefusedPage,
})

const nameOf = (path: string) => path.split('/').at(-1)!
const failed = (title: string, e: unknown) => toast({ tone: 'bad', title, detail: e instanceof Error ? e.message : String(e) })
function saveAs(name: string, bytes: ArrayBuffer) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([bytes]))
  link.download = name
  link.click()
  // Some browsers read it only after the click.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}
const never = () => () => {}
/** The same workspace, with another file open. */
const fileAt = (path: string | undefined) => (old: { owner: string; repo: string }) => ({ ...old, _splat: path })
const nobody: Present[] = []
function aboutOf(history: string): HistoryAbout {
  if (history === '/') return { kind: 'all' }
  return history.endsWith('/') ? { kind: 'folder', path: history.slice(0, -1) } : { kind: 'file', path: history }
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
  const file = _splat || undefined
  const { changes: openChange, commit: openCommit, at: browsed, committing: isCommitOpen = false, history: askedHistory, line: askedLine, column: askedColumn = 1 } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const router = useRouter()
  const queryClient = useQueryClient()
  const { data: workspace, error: refused } = useSuspenseQuery(workspaceQuery(slug))
  const branch = workspace.default_branch
  const canEdit = workspace.role !== 'view'

  const [isEditing, setIsEditing] = useState(() => wasEditing(slug))
  const joinedId = (canEdit && isEditing && workspace.sessions[0]?.id) || null
  // An older version is only read, but the session stays connected for when this comes back to it.
  const sessionId = browsed ? null : joinedId
  const { data: session } = useQuery({ ...sessionQuery(slug, sessionId ?? ''), enabled: sessionId !== null })
  // Still there while an older commit is on screen.
  const { data: joined } = useQuery({ ...sessionQuery(slug, joinedId ?? ''), enabled: joinedId !== null })
  const { data: newest } = useQuery({ ...mainQuery(slug), enabled: sessionId === null && !browsed })
  const { data: older, error: missing } = useQuery({ ...filesAtQuery(slug, browsed ?? ''), enabled: !!browsed })
  const { data: browsedEntry } = useQuery({ ...logEntryQuery(slug, browsed ?? ''), enabled: !!browsed })
  const main = browsed ? older : newest
  const files = (sessionId ? session : main)?.files
  const at = sessionId ? sessionUrl(slug, sessionId) : main && commitUrl(slug, main.commit)

  /** The file that the changes, in the editor's place, are open at. */
  const compared = sessionId !== null && openChange ? openChange : null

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
  const [goTo, setGoTo] = useState<SourcePlace | null>(() => (file && askedLine ? { path: file, line: askedLine, column: askedColumn } : null))
  const [reveal, setReveal] = useState<PagePlace | null>(null)
  const [liveText, setLiveText] = useState<{ path: string; text: Y.Text } | null>(null)

  const [isTreeShown, setIsTreeShown] = useState(true)
  const [treeGoTo, setTreeGoTo] = useState<string | null>(null)
  const [treeWidth, setTreeWidth] = useState(232)
  const [previewWidth, setPreviewWidth] = useState(() => Math.max(320, Math.round(window.innerWidth * 0.38)))
  const [view, setView] = useState<'write' | 'split' | 'read'>('split')
  const [lastRevealed, setLastRevealed] = useState<string>()
  /** Only the source's place can show a file without pages. */
  const showIfPageless = (path: string | undefined) => {
    if (path && !path.endsWith('.typ') && view === 'read') setView('split')
  }
  // Going back and a rename change the file too.
  const [lastFile, setLastFile] = useState(file)
  if (file !== lastFile) {
    setLastFile(file)
    showIfPageless(file)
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
  const [jump, setJump] = useState<Jump | null>(null)
  const [isResolving, setIsResolving] = useState(false)
  const [isShowingSettings, setIsShowingSettings] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  // Git keeps no empty folders, so one is only here until it has a file.
  const [newFolders, setNewFolders] = useState<string[]>([])

  // The addresses of what the functions below open.
  const hrefTo = useCallback((path: string | undefined, search: Search) => router.buildLocation({ to: Route.fullPath, params: { owner, repo: slug, _splat: path }, search }).href, [router, owner, slug])
  const hrefOfFile = useCallback((path: string, place?: { line: number; column: number }) => hrefTo(path, { at: browsed, line: place?.line, column: place?.column }), [hrefTo, browsed])
  const hrefOfChanges = useCallback((path: string) => hrefTo(file, { changes: path }), [hrefTo, file])
  const hrefOfCommit = (id: string) => hrefTo(file, { commit: id, at: browsed })
  const hrefOfBrowsing = (commit: string) => hrefTo(file, { at: commit })
  const hrefOfNow = hrefTo(file, { commit: openCommit })

  const show = (path: string | undefined, isRenamed = false) => {
    jumps.leaveFor(path)
    // A jump is for one visit; opening another file by hand forgets it.
    setGoTo((jump) => (jump?.path === path ? jump : null))
    // The changes, or a commit, stay in the editor's place while the file gets a new name.
    if (isRenamed) return void navigate({ params: fileAt(path), search: (old) => ({ ...old, changes: old.changes === file ? path : old.changes }), replace: true })
    showIfPageless(path)
    // The list of changes can be what the address was for.
    void navigate({ params: fileAt(path), search: (old) => ({ at: browsed, committing: file ? undefined : old.committing }), replace: !file && !compared && !openCommit })
  }
  const tabs = useFileTabs(slug, file, show)
  function closeFile(path: string) {
    if (!openCommit) return tabs.close(path)
    tabs.close(path, (next) => void navigate({ params: fileAt(next), search: { commit: openCommit, at: browsed }, replace: true }))
  }
  const showCommit = (id: string | undefined) => {
    keepPlace()
    if (id && view === 'read') setView('split')
    void navigate({ search: { commit: id, at: browsed } })
  }
  const commitTabs = useFileTabs(`${slug}:commits`, openCommit, showCommit)
  /** For when the editor comes back: the cursor is then where it was. */
  function keepPlace() {
    if (file && !compared && !openCommit) setGoTo({ path: file, ...cursor.get() })
  }
  function showChanges(path: string) {
    keepPlace()
    if (view === 'read') setView('split')
    setJump({ path })
    void navigate({ search: { changes: path }, replace: !!compared })
  }
  function startCommit() {
    if (isStuck) return setIsResolving(true)
    setIsCommitOpen(true)
  }
  // An older commit has no list of changes, so opening it goes back to now.
  const setIsCommitOpen = (isOpen: boolean) => {
    // The list shows what is saved, described without waiting. If this fails, the next autosave does it.
    if (isOpen && sessionId) void saveSession(slug, sessionId).catch(() => {})
    void navigate({ search: (old) => ({ ...old, ...(isOpen && { at: undefined }), committing: isOpen || undefined }), replace: true })
  }
  const closeChanges = () => void navigate({ search: {}, replace: true })
  const [historyAbout, setHistoryAbout] = useState<HistoryAbout | null>(() => (askedHistory ? aboutOf(askedHistory) : null))
  const [historyQuery, setHistoryQuery] = useState('')
  /** The commit last opened from one file's history, which shows that file first. */
  const [openedFor, setOpenedFor] = useState<{ commit: string; names: string[] } | null>(null)
  function showHistory(about: HistoryAbout) {
    setHistoryQuery('')
    setHistoryAbout(about)
  }
  async function browseAt(commit: string) {
    try {
      // Read first, so the screen changes once.
      await queryClient.ensureQueryData(filesAtQuery(slug, commit))
    } catch (e) {
      return failed("Couldn't open that version", e)
    }
    keepPlace()
    void navigate({ search: { at: commit } })
  }
  function backToNow() {
    keepPlace()
    void navigate({ search: { commit: openCommit } })
  }

  const has = (path: string | null | undefined): path is string => !!path && !!files?.some((f) => f.path === path)
  const exists = has(file)
  // Everyone else here, and the files they have open.
  const { data: me } = useSuspenseQuery(meQuery)
  const present = useSyncExternalStore(socket?.subscribe ?? never, () => socket?.getPeople() ?? nobody)
  const others = useMemo(() => present.filter((p) => p.id !== me?.id).map((p) => ({ id: p.id, name: p.name, avatarUrl: p.avatar_url, paths: p.paths })), [present, me])
  const people = useMemo(() => {
    const byPath = new Map<string, Person[]>()
    for (const person of others) for (const path of person.paths) byPath.set(path, [...(byPath.get(path) ?? []), person])
    return byPath
  }, [others])
  const loadAhead = useLoadAhead(sessionId ? socket : null, (path) => main && void queryClient.prefetchQuery(fileAtQuery(slug, main.commit, path)))
  const jumpsMoved = (from: string, to: string) => jumps.moved((path) => movedPath(path, from, to))
  useKeptOpen(socket, sessionId && exists && !isImage(file) ? file : undefined, jumpsMoved)

  // The preview follows the open file unless it is kept on one. Beside an image or anything else without pages, it stays on the last document.
  const pinKey = `typst-editor:main:${slug}`
  // A renamed file has its new name only here until it is committed, so its earlier ones are kept too.
  const [pinned, setPinned] = useState(() => localStorage.getItem(pinKey)?.split('\n') ?? [])
  const lastKey = `typst-editor:previewed:${slug}`
  const [lastPreviewed, setLastPreviewed] = useState(() => sessionStorage.getItem(lastKey))
  const chosen = pinned.find(has) || (exists && file.endsWith('.typ') && file) || null
  if (chosen && chosen !== lastPreviewed) setLastPreviewed(chosen)
  useEffect(() => {
    if (lastPreviewed) sessionStorage.setItem(lastKey, lastPreviewed)
  }, [lastKey, lastPreviewed])
  const compiled = chosen ?? [lastPreviewed, 'main.typ'].find((path) => path?.endsWith('.typ') && has(path)) ?? null
  const opened = useCommit(slug, openCommit, pinned)
  const hasPages = compiled !== null || !!opened.main
  const isPreviewShown = view !== 'write' && hasPages
  const isSourceShown = view !== 'read' || !hasPages
  // The new file list can come before word of where the file went, so a file missing from it is still followed.
  const isFileInEditor = isSourceShown && exists && !compared && !openCommit
  const areChangesMarked = isFileInEditor && !!sessionId && !!file && !isImage(file)
  const shownHere = compared ? (has(compared) ? compared : null) : isSourceShown ? (exists ? file : null) : compiled
  const shown = browsed || openCommit ? null : shownHere
  // Arriving without a file opens the one in the preview. Closing every tab later leaves none open.
  const hasArrived = useRef(false)
  const arrive = useEffectEvent(() => {
    if (!file && compiled && !compared && !openCommit) show(compiled)
    // Said once: closing the history, or moving the cursor, has to last through a reload.
    else if (askedHistory || askedLine) void navigate({ search: (old) => ({ ...old, history: undefined, line: undefined, column: undefined }), replace: true })
  })
  const isLoaded = files !== undefined
  useEffect(() => {
    if (!isLoaded || hasArrived.current) return
    hasArrived.current = true
    arrive()
  }, [isLoaded])
  useEffect(() => socket?.lookAt(shown), [socket, shown])
  function pin(next: string[]) {
    if (next.length > 0) localStorage.setItem(pinKey, next.join('\n'))
    else localStorage.removeItem(pinKey)
    setPinned(next)
  }
  /** Tabs and the preview follow a file, or a folder's files, to a new name. */
  function moved(from: string, to: string) {
    jumpsMoved(from, to)
    tabs.moved(from, to)
    setLastPreviewed((old) => old && movedPath(old, from, to))
    // A folder's deleted files stay where they were.
    const deleted = new Set(session?.changes.filter((c) => c.kind === 'deleted').map((c) => c.path))
    setCommitForm((old) => ({ ...old, left: new Set([...old.left].map((path) => (deleted.has(path) ? path : movedPath(path, from, to)))) }))
    // The file list can have the new name already.
    const path = pinned.find((path) => path === from || has(path))
    const next = path && movedPath(path, from, to)
    if (next && next !== path) pin([...new Set([next, ...pinned])])
  }
  /** Someone renamed the open file. Goes with it right away: the file list may take a while, or not come at all offline. */
  function followOpenFile(sessionId: string, from: string, to: string) {
    const query = sessionQuery(slug, sessionId)
    queryClient.setQueryData(
      query.queryKey,
      (old) =>
        old && {
          ...old,
          // Another file can have the new name in the old list, when the two were swapped.
          files: old.files.some((f) => f.path === to) ? old.files : old.files.map((f) => (f.path === from ? { ...f, path: to } : f)),
        },
    )
    moved(from, to)
    void queryClient.invalidateQueries(query)
  }
  const { data: uses } = useQuery({ ...usesQuery(at ?? '', files ?? []), enabled: !!at && !!files })
  const users = useMemo(() => (uses && file ? usersOf(uses, file) : []), [uses, file])
  const previewable = useMemo(() => (uses && compiled ? documentsAmong(uses, usersOf(uses, compiled)).slice(0, 3) : []), [uses, compiled])
  function togglePin() {
    const previewed = opened.main ?? compiled
    pin(pinned.length > 0 || !previewed ? [] : [previewed])
  }

  // After every render: the server starts only once a Typst file is on screen,
  // and going to a definition needs the current `show`.
  useEffect(() => {
    if (sessionId && session) updateLanguage(slug, sessionId, { files: session.files, open: show })
  })

  function jumpTo(path: string) {
    if (view === 'read') setView('split')
    // An earlier place in the same file would win over the one jumped to.
    setGoTo(null)
    show(path)
  }
  // Before the editor of a new version takes over, so that the place in the old one is known.
  useLayoutEffect(() => jumps.update({ version: browsed, shown: file, has, open: jumpTo }))

  function switchTo(editing: boolean) {
    rememberEditing(slug, editing)
    setIsEditing(editing)
    // The same place as before, now that the editor is a new one.
    if (file && !openCommit) setGoTo({ path: file, ...cursor.get() })
  }
  /** The workspace as it is now, with the list of what isn't committed. */
  function openUncommitted(path?: string) {
    switchTo(true)
    void navigate({ params: fileAt(path), search: { committing: true } })
  }
  const edit = useMutation({
    mutationFn: async () => {
      const { id } = await startSession(slug)
      await Promise.all([queryClient.fetchQuery(sessionQuery(slug, id)), queryClient.invalidateQueries(workspaceQuery(slug))])
    },
    onSuccess: () => switchTo(true),
    onError: (e) => failed("Couldn't start editing", e),
  })

  const ended = useEffectEvent(async () => {
    switchTo(false)
    try {
      await queryClient.fetchQuery({ ...workspaceQuery(slug), retry: false })
    } catch {
      return
    }
    toast({ tone: 'bad', title: 'Editing was closed', detail: `Someone discarded everything that was not committed. This is ${branch}.` })
  })
  useEffect(() => {
    if (connection === 'ended') void ended()
  }, [connection])

  const liveId = workspace.sessions[0]?.id
  const lowered = useEffectEvent((id: string) => {
    const hasUnsent = hasUnsentEdits(id)
    void keepUnsentTexts(slug, id, 'read-only')
    if (!isEditing && !hasUnsent) return
    if (isEditing) switchTo(false)
    toast({
      tone: 'bad',
      title: 'You can only view this workspace now',
      detail: hasUnsent ? "Your last edits couldn't be sent. They are kept in this browser." : undefined,
    })
  })
  useEffect(() => {
    if (!canEdit && liveId) lowered(liveId)
  }, [canEdit, liveId])

  /** Runs a file operation, then reloads the tree. Says whether it worked. */
  async function change(title: string, operation: (session: string) => Promise<unknown>) {
    if (!sessionId) return false
    let isDone = true
    try {
      await operation(sessionId)
    } catch (e) {
      isDone = false
      failed(title, e)
    }
    await queryClient.invalidateQueries(sessionQuery(slug, sessionId))
    return isDone
  }
  async function createFile(path: string) {
    if (!isValidPath(path)) return void toast({ tone: 'bad', title: `${path} can't be used as a name` })
    if (await change(`Couldn't create ${path}`, (id) => writeFile(slug, id, path, ''))) tabs.openToStay(path)
  }

  // The document that images can be put in.
  const typing = sessionId && file && shown === file && isSourceShown && file.endsWith('.typ') ? file : null
  const openSource = useRef<LiveSourceHandle>(null)
  const editor = useRef<EditorHandle>(null)
  function insertImages(paths: string[], into: string) {
    if (openSource.current?.path === into) openSource.current.insertImages(paths)
    else toast({ tone: 'bad', title: `Open ${into} to insert the image` })
  }

  const inFolder = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)
  async function rename(from: string, to: string) {
    const isEmptyFolder = !treeFiles.some((path) => inFolder(path, from))
    if (!isEmptyFolder && !(await change(`Couldn't rename ${from}`, (id) => renamePath(slug, id, from, to)))) return false
    setNewFolders((old) => old.map((path) => movedPath(path, from, to)))
    moved(from, to)
    return true
  }
  function remove(path: string) {
    if (treeFiles.some((other) => inFolder(other, path))) setDeleting(path)
    else setNewFolders((old) => old.filter((other) => !inFolder(other, path)))
  }

  async function upload(dir: string, uploads: File[]) {
    const paths = uploads.map((f) => (dir ? `${dir}/${f.name}` : f.name))
    if (!(await change("Couldn't upload", (id) => Promise.all(uploads.map((f, i) => writeFile(slug, id, paths[i], f)))))) return
    const images = paths.filter((path) => IMAGE.test(path))
    toast({
      tone: 'ok',
      title: uploads.length === 1 ? `${uploads[0].name} uploaded` : `${uploads.length} files uploaded`,
      detail: dir ? `To the folder ${dir}` : 'Not in any folder',
      action: images.length > 0 && typing ? { label: `Insert in ${nameOf(typing)}`, run: () => insertImages(images, typing) } : undefined,
    })
  }

  async function duplicate(path: string) {
    let copy = ''
    const done = await change(`Couldn't duplicate ${path}`, async (id) => {
      await socket?.arrived(path)
      copy = await duplicateFile(slug, id, path)
    })
    if (done) tabs.openToStay(copy)
  }
  async function downloadFile(path: string) {
    if (!at) return
    try {
      await socket?.arrived(path)
      const bytes = sessionId ? await readFileNow(slug, sessionId, path) : await (await request(fileUrlAt(at, path))).arrayBuffer()
      saveAs(nameOf(path), bytes)
    } catch (e) {
      failed(`Couldn't download ${path}`, e)
    }
  }

  async function showInSource(place: PagePlace) {
    if (!compiled || !at) return
    const found = await jumpToSource(at, compiled, place)
    if (found) openAt(found)
  }
  function openAt(place: SourcePlace) {
    if (view === 'read') setView('split')
    jumps.leaveFor(place.path)
    setGoTo({ ...place })
    if (place.path !== file || compared || openCommit) void navigate({ params: fileAt(place.path), search: { at: browsed } })
  }
  function openProblem({ place }: Problem) {
    if (!place) return
    if (!hasCommitPages || !opened.version) return openAt(place)
    if (view === 'read') setView('split')
    // It is in the commit's files, not in the ones here now.
    setGoTo({ ...place })
    void navigate({ params: fileAt(place.path), search: { at: opened.version.commit } })
  }
  function hrefOfProblem({ place }: Problem) {
    if (!place) return
    if (!hasCommitPages || !opened.version) return hrefOfFile(place.path, place)
    return hrefTo(place.path, { at: opened.version.commit, line: place.line, column: place.column })
  }
  function openUser(path: string) {
    // A pinned preview doesn't follow the file, which would stay out of sight.
    if (view === 'read' && pinned.some(has)) setView('split')
    show(path)
  }
  async function showInPreview() {
    if (!compiled || !file || !at) return
    if (view === 'write') setView('split')
    const found = await jumpToPage(at, compiled, { path: file, ...cursor.get() })
    if (found) setReveal(found)
  }
  const pdf = opened.version && opened.main ? pdfUrl(commitUrl(slug, opened.version.commit), opened.main) : at && compiled ? pdfUrl(at, compiled) : undefined

  const conflicts = useMemo(() => (sessionId ? (session?.conflicts ?? []) : []), [sessionId, session])
  const changes = useMemo(() => {
    const kinds = new Map<string, ChangeKind>()
    if (!sessionId || !session) return kinds
    for (const { path, kind } of session.changes) kinds.set(path, kind)
    for (const { path } of session.conflicts) kinds.set(path, 'conflict')
    return kinds
  }, [sessionId, session])
  const renames = useMemo(
    () => new Map(session?.changes.flatMap((c) => (c.kind === 'renamed' ? [[c.path, c.from] as const] : []))),
    [session],
  )
  // A deleted file stays in the tree, crossed out, until that is committed.
  const treeFiles = useMemo(
    () => [...new Set([...(files ?? []).map((f) => f.path), ...[...changes].filter(([, kind]) => kind === 'deleted').map(([path]) => path)])],
    [files, changes],
  )
  const emptyFolders = useMemo(() => newFolders.filter((folder) => !treeFiles.some((path) => path.startsWith(`${folder}/`))), [newFolders, treeFiles])
  const changedCount = new Set([...changes.keys(), ...(sessionId ? (session?.settled ?? []) : [])]).size
  /** Nothing can be committed before a conflict is settled. */
  const isStuck = conflicts.length > 0 && changedCount === conflicts.length

  function openByName(name: string) {
    const path = findByName((files ?? []).map((f) => f.path), name, file)
    if (!path) return `No file named ${name}`
    show(path)
  }

  const togglePreview = () => setView(isPreviewShown ? 'write' : 'split')
  function goToInTree() {
    if (!file) return
    setIsTreeShown(true)
    setTreeGoTo(file)
  }

  const ownCommands: Command[] = [
    { id: 'open', title: 'Search files and text', shortcut: 'mod+p', ex: ['open', 'e', 'edit'], run: () => openPalette('files'), runWith: openByName },
    { id: 'text', title: 'Search text in every file', shortcut: 'mod+shift+f', run: () => openPalette('text') },
    { id: 'commands', title: 'Show all commands', shortcut: 'mod+shift+p', run: () => openPalette('commands') },
    { id: 'edit', title: 'Edit', ex: ['edit'], enabled: canEdit && !sessionId && !browsed, run: () => edit.mutate() },
    { id: 'commit', title: `Commit to ${branch}`, shortcut: 'mod+s', ex: ['commit', 'w'], enabled: sessionId !== null, run: startCommit },
    { id: 'changes', title: 'Show what changed', shortcut: 'ctrl+shift+g', enabled: sessionId !== null, run: () => setIsCommitOpen(!isCommitOpen) },
    { id: 'resolve', title: 'Resolve conflicts', enabled: conflicts.length > 0, run: () => setIsResolving(true) },
    { id: 'history', title: 'Show history of this file', ex: ['history'], enabled: exists, run: () => file && showHistory({ kind: 'file', path: file }) },
    { id: 'all-history', title: 'Show history of the workspace', run: () => showHistory({ kind: 'all' }) },
    { id: 'now', title: 'Back to now', enabled: !!browsed, run: backToNow },
    { id: 'reveal', title: 'Show the cursor in the preview', shortcut: 'mod+enter', ex: ['preview'], enabled: !!compiled && exists && !openCommit && !isCommitOpen, run: () => void showInPreview() },
    { id: 'preview', title: isPreviewShown ? 'Hide the preview' : 'Show the preview', shortcut: 'mod+alt+b', enabled: hasPages, run: togglePreview },
    { id: 'pdf', title: 'Export PDF', ex: ['pdf'], enabled: !!pdf, run: () => void window.open(pdf, '_blank', 'noreferrer') },
    { id: 'pin', title: pinned.length > 0 ? 'Preview the open file' : `Keep previewing ${compiled}`, ex: ['pin'], enabled: !!compiled, run: togglePin },
    { id: 'files', title: isTreeShown ? 'Hide the files' : 'Show the files', shortcut: 'mod+b', run: () => setIsTreeShown(!isTreeShown) },
    { id: 'in-tree', title: 'Go to the open file in the file tree', shortcut: 'mod+shift+e', enabled: !!file && treeFiles.includes(file), run: goToInTree },
    // Away from macOS, Ctrl+- makes the page smaller.
    { id: 'back', title: 'Go back to where you were', shortcut: isMac ? 'ctrl+-' : 'mod+alt+-', run: () => jumps.go(-1) },
    { id: 'forward', title: 'Go forward again', shortcut: isMac ? 'ctrl+shift+-' : 'mod+alt+shift+-', run: () => jumps.go(1) },
    { id: 'line', title: 'Go to line', shortcut: 'ctrl+g', enabled: isFileInEditor && !isImage(file), run: () => editor.current?.run(gotoLine) },
    { id: 'change', title: 'Show or hide the change at the cursor', shortcut: "mod+'", enabled: areChangesMarked, run: () => editor.current?.run(toggleChangeAtCursor) },
    { id: 'every-change', title: 'Show or hide every change in this file', shortcut: "mod+shift+'", enabled: areChangesMarked, run: () => editor.current?.run(toggleAllChanges) },
    { id: 'next-change', title: 'Go to the next change', shortcut: 'mod+f8', enabled: areChangesMarked, run: () => editor.current?.run(nextChange) },
    { id: 'previous-change', title: 'Go to the previous change', shortcut: 'mod+shift+f8', enabled: areChangesMarked, run: () => editor.current?.run(previousChange) },
    { id: 'close', title: 'Close this file', ex: ['q', 'quit', 'wq', 'x'], enabled: !!compared || !!openCommit || !!file, run: () => (openCommit ? commitTabs.close(openCommit) : compared ? closeChanges() : file && tabs.close(file)) },
    { id: 'vim', title: vim ? 'Turn vim keys off' : 'Turn vim keys on', run: () => setVim(!vim) },
    { id: 'stop', title: 'Stop editing', enabled: !!sessionId, run: () => switchTo(false) },
  ]

  const moreEntries: MenuEntry[] = []
  if (sessionId) moreEntries.push({ label: 'Stop editing', icon: <Eye size={14} />, run: () => switchTo(false) })
  if (sessionId && workspace.role === 'admin') moreEntries.push('separator')
  if (workspace.role === 'admin') moreEntries.push({ label: 'Workspace settings…', icon: <Settings size={14} />, run: () => setIsShowingSettings(true) })

  // A commit's pages are of other files than the ones listed here.
  const hasCommitPages = !!opened.version && !!opened.main
  const marks = useMemo(() => marksIn(problems, file), [problems, file])
  const errorFiles = useMemo(() => (hasCommitPages ? undefined : filesWithErrors(problems)), [problems, hasCommitPages])

  const editorOptions = {
    marks,
    jumps,
    vimKeys: vim,
    relativeNumbers: relative,
    goTo: goTo?.path === file ? goTo : null,
    onCursor: cursor.set,
    onVimMode: setVimMode,
  }

  function source() {
    if (!file) {
      return (
        <EmptyState icon={<FileText size={20} />} title="No file open" action={<Button onPress={() => openPalette('files')}>Search files and text</Button>}>
          Pick one on the left.
        </EmptyState>
      )
    }
    if (!exists || !at) {
      return (
        <EmptyState icon={<FileText size={20} />} title={changes.get(file) === 'deleted' ? 'This file was deleted' : 'No such file'}>
          {changes.get(file) === 'deleted' ? `${file} goes from ${branch} when that is committed.` : browsed ? `${file} wasn't in this version.` : `${file} isn't in this workspace.`}
        </EmptyState>
      )
    }
    if (isImage(file)) return <ImageView key={file} at={at} path={file} />
    if (!sessionId) return main && <CommittedSource key={file} {...editorOptions} editor={editor} workspace={slug} commit={main.commit} path={file} readOnly={browsed ? 'This is an older version, so it can only be read' : canEdit ? 'Press Edit to make changes' : 'You can only view this workspace'} />
    return (
      socket &&
      session && (
        <LiveSource
          key={file}
          {...editorOptions}
          editor={editor}
          handle={openSource}
          socket={socket}
          path={file}
          base={{ commit: session.base_commit, path: renames.get(file) ?? file }}
          onLiveText={setLiveText}
          onEdit={() => tabs.keep(file)}
          onMoved={(to) => followOpenFile(sessionId, file, to)}
        />
      )
    )
  }

  // Following a link or going back jumps too.
  const openJump = useMemo(() => (jump && jump.path === compared ? jump : { path: compared ?? '' }), [jump, compared])
  const openEntries = useQueries({ queries: commitTabs.paths.map((id) => logEntryQuery(slug, id)) })
  const extraTabs: ExtraTab[] = commitTabs.paths.map((id, i) => ({
    id,
    name: openEntries[i].data?.summary ?? id.slice(0, 7),
    icon: <History size={13} />,
    href: hrefOfCommit(id),
    isPassing: commitTabs.passing === id,
    onKeep: () => commitTabs.keep(id),
    onSelect: () => showCommit(id),
    onClose: () => commitTabs.close(id),
  }))
  if (compared) extraTabs.push({ id: 'changes', name: 'Uncommitted changes', icon: <GitCommitHorizontal size={14} />, href: hrefOfChanges(compared), onClose: closeChanges })

  const isFileShowing = !openCommit && !compared
  const allTabs = [
    ...tabs.paths.map((path) => ({ name: nameOf(path), run: () => (path === file && isFileShowing ? undefined : show(path)) })),
    ...extraTabs.map(({ name, onSelect }) => ({ name, run: () => onSelect?.() })),
  ]
  // Elsewhere than on macOS, Alt has the tabs in Zed and VS Code too.
  const toTabs = allTabs.slice(0, 9).map(({ name, run }, i): Command => ({ id: `tab-${i + 1}`, title: `Go to tab ${i + 1}: ${name}`, shortcut: `${isMac ? 'ctrl' : 'alt'}+${i + 1}`, run }))
  const commands = [...ownCommands, ...toTabs]
  useCommands(commands)

  function commitPane() {
    if (opened.error) return <EmptyState icon={<History size={20} />} title="Couldn't open this commit">{opened.error.message}</EmptyState>
    if (opened.entry?.id !== openCommit || !opened.entry) return <Loading />
    const about = openedFor?.commit === openCommit ? openedFor?.names : undefined
    return (
      <Entry
        key={openCommit}
        slug={slug}
        entry={opened.entry}
        isAbout={about ? (changed) => about.includes(changed.path) || (changed.kind === 'renamed' && about.includes(changed.from)) : undefined}
        onShowFile={(path) => showHistory({ kind: 'file', path })}
        onOpenChanges={openUncommitted}
        onBrowse={(commit) => void browseAt(commit)}
        hrefOfBrowsing={hrefOfBrowsing}
      />
    )
  }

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
            <div {...stylex.props(styles.settings)}>
              <Switch isSelected={vim} onChange={setVim}>
                Vim keys
              </Switch>
              <Switch isSelected={relative} onChange={setRelative}>
                Relative line numbers
              </Switch>
            </div>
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
        trigger={
          browsed ? (
            <CommitButton commit={browsed} summary={browsedEntry?.summary} />
          ) : (
            <BranchButton branch={branch} isSaved={!sessionId || (connection === 'connected' && !isUnsaved)} />
          )
        }
        about={historyAbout}
        onAbout={setHistoryAbout}
        query={historyQuery}
        onQuery={setHistoryQuery}
        working={joinedId && joined ? { session: joined, form: commitForm } : null}
        onOpenWorking={(path) => (path ? showChanges(path) : void navigate({ search: { commit: openCommit, committing: true } }))}
        hrefOfWorking={(path) => (path ? hrefOfChanges(path) : hrefTo(file, { commit: openCommit, committing: true }))}
        selected={openCommit}
        onOpen={({ id }, names) => {
          setOpenedFor(names.length > 0 ? { commit: id, names } : null)
          showCommit(id)
        }}
        hrefOf={hrefOfCommit}
        onBrowse={(commit) => void browseAt(commit)}
        hrefOfBrowsing={hrefOfBrowsing}
      />
      {browsed && (
        <LinkButton size="sm" href={hrefOfNow} onFollow={backToNow}>
          Back to now
        </LinkButton>
      )}
      {sessionId ? (
        session && (
          <>
            <ChangesMenu
              count={changedCount}
              isOpen={isCommitOpen}
              onOpenChange={setIsCommitOpen}
              slug={slug}
              session={session}
              branch={branch}
              changes={changes}
              renames={renames}
              isSaving={isUnsaved}
              form={commitForm}
              onForm={setCommitForm}
              selected={compared}
              onSelect={showChanges}
              hrefOf={hrefOfChanges}
              onResolve={() => {
                setIsCommitOpen(false)
                setIsResolving(true)
              }}
              onCommitted={() => {
                if (compared) closeChanges()
                else setIsCommitOpen(false)
              }}
              onHeld={() => setIsCommitOpen(true)}
              onOpenAt={(path, line) => {
                openAt({ path, line: line ?? 1, column: 1 })
                if (path === file && !compared && !openCommit) setIsCommitOpen(false)
              }}
              hrefAt={(path, line) => hrefOfFile(path, line ? { line, column: 1 } : undefined)}
            />
            {isStuck && (
              <Button variant="primary" size="sm" onPress={() => setIsResolving(true)}>
                <TriangleAlert size={14} />
                Resolve {conflicts.length === 1 ? 'conflict' : 'conflicts'}
              </Button>
            )}
          </>
        )
      ) : (
        <>
          <span {...stylex.props(styles.readOnly)}>
            <Lock size={13} />
            Read only
          </span>
          {canEdit && !browsed && (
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
      <EmptyState icon={<History size={20} />} title="Couldn't open that version" action={<LinkButton href={hrefOfNow} onFollow={backToNow}>Back to now</LinkButton>}>
        {missing.message}
      </EmptyState>
    )
  }
  if (!files || !at) {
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
        bar={bar}
        side={
          isTreeShown && (
            <>
              <Pane width={treeWidth}>
                <FileTree
                  title="Files"
                  tight
                  bare
                  files={treeFiles}
                  selected={file}
                  goTo={treeGoTo}
                  onWent={() => setTreeGoTo(null)}
                  changes={sessionId ? changes : undefined}
                  renames={renames}
                  errors={errorFiles}
                  people={people}
                  canEdit={sessionId !== null}
                  storageKey={foldersKey(slug)}
                  lastRevealed={lastRevealed}
                  onReveal={setLastRevealed}
                  onSelect={show}
                  hrefOf={hrefOfFile}
                  onPoint={(path) => loadAhead(has(path) ? path : null)}
                  onKeep={tabs.keep}
                  onCreate={(path) => void createFile(path)}
                  emptyFolders={browsed ? undefined : emptyFolders}
                  onCreateFolder={(path) => setNewFolders((old) => [...old, path])}
                  onRename={rename}
                  onDuplicate={(path) => void duplicate(path)}
                  onDownload={(path) => void downloadFile(path)}
                  onHistory={(path, isFolder) => showHistory({ kind: isFolder ? 'folder' : 'file', path })}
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
          <StatusBar flush bare>
            {sessionId && (connection === 'offline' || connection === 'signed-out') && <SyncProblem state={connection} />}
            {sessionId && connection === 'signed-out' && (
              <StatusItem href={`/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`}>Sign in</StatusItem>
            )}
            {vim && !openCommit && (compared || (file && exists && !isImage(file))) && <VimMode mode={vimMode} />}
            <Problems problems={problems} file={file} onOpen={openProblem} hrefOf={hrefOfProblem} />
            <StatusSpace />
            {!compared && !openCommit && <UsedBy users={users} onOpen={openUser} hrefOf={hrefOfFile} />}
            {sessionId && !compared && !openCommit && exists && !isImage(file) && <CursorPlace cursor={cursor} />}
          </StatusBar>
        }
      >
        {socket && session && file && !isImage(file) && !isFileInEditor && (
          <FollowRename key={`${file} ${exists}`} socket={socket} path={file} onMoved={(to) => followOpenFile(session.id, file, to)} />
        )}
        {socket && session && !chosen && lastPreviewed && lastPreviewed !== file && (
          <FollowRename key={`previewed ${lastPreviewed} ${has(lastPreviewed)}`} socket={socket} path={lastPreviewed} onMoved={(to) => moved(lastPreviewed, to)} />
        )}
        {isSourceShown && (
          <Pane>
            <div {...stylex.props(styles.tabRow)}>
              <FileTabs paths={tabs.paths} selected={file} passing={tabs.passing} changed={new Set(changes.keys())} onKeep={tabs.keep} onSelect={show} hrefOf={hrefOfFile} onClose={closeFile} extras={extraTabs} extra={openCommit ?? (compared ? 'changes' : undefined)} />
              <div {...stylex.props(styles.tabActions)}>
                <IconButton label="File history" size="sm" isDisabled={!exists} onPress={() => file && showHistory({ kind: 'file', path: file })}>
                  <History size={15} />
                </IconButton>
              </div>
            </div>
            <KeptTextsBanner slug={slug} />
            {conflicts.length > 0 && !openCommit && (
              <Banner
                tone="warn"
                action={
                  // While nothing else can be done, it is the main button.
                  !isStuck && (
                    <Button size="sm" onPress={() => setIsResolving(true)}>
                      Resolve
                    </Button>
                  )
                }
              >
                {conflicts.length === 1 ? `${nameOf(conflicts[0].path)} was` : `${conflicts.length} files were`} also changed on {branch}. Resolve{' '}
                {conflicts.length === 1 ? 'it' : 'them'} before committing.
              </Banner>
            )}
            <div {...stylex.props(styles.source)}>
              {openCommit ? (
                commitPane()
              ) : compared && session && socket ? (
                <ChangesPane slug={slug} session={session} socket={socket} jump={openJump} vimKeys={vim} onVimMode={setVimMode} onOpen={show} hrefOf={hrefOfFile} onLiveText={setLiveText} onMoved={jumpsMoved} />
              ) : (
                source()
              )}
            </div>
          </Pane>
        )}
        {hasPages && (
          <>
            {isPreviewShown && isSourceShown && <ResizeHandle divider label="Resize preview" side="right" width={previewWidth} min={260} max={1100} onResize={setPreviewWidth} />}
            <Pane width={isSourceShown ? previewWidth : undefined} hidden={!isPreviewShown}>
              <Preview
                {...(opened.version && opened.main
                  ? { filesUrl: filesAtUrl(slug, opened.version.commit), version: opened.version.commit, files: opened.version.files, main: opened.main, at: opened.version.commit.slice(0, 7), live: null }
                  : {
                      filesUrl: `${at}/files`,
                      version: sessionId ?? browsed ?? 'committed',
                      files,
                      main: compiled ?? '',
                      at: browsed?.slice(0, 7),
                      live: sessionId ? liveText : null,
                      onClickPage: (place) => void showInSource(place),
                      onEnterPages: () => void (compiled && prepareJumps(at, compiled)),
                    })}
                reveal={reveal}
                onProblems={setProblems}
                whenEmpty={
                  !hasCommitPages && compiled && previewable.length > 0 && (
                    <EmptyState
                      icon={<FileText size={20} />}
                      title={`${nameOf(compiled)} has no pages of its own`}
                      action={previewable.map((path) => (
                        <Button key={path} size="sm" onPress={() => pin([path])}>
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
                canFix={!browsed && !openCommit}
                actions={
                  <>
                    <span {...stylex.props(styles.roomy)}>
                      <IconLink label="Export PDF" size="sm" href={pdf} target="_blank" rel="noreferrer">
                        <Download size={15} />
                      </IconLink>
                      <IconToggle label="Keep previewing this file" size="sm" isSelected={pinned.length > 0} onChange={togglePin}>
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
        files={files.map((f) => f.path)}
        commands={commands}
        onOpenFile={show}
        hrefOf={hrefOfFile}
        onOpenLine={(path, line, column) => openAt({ path, line, column })}
        onCreateFile={sessionId ? (path) => void createFile(path) : undefined}
        onClose={() => setPalette(null)}
      />
      <WorkspaceSettings workspace={workspace} isOpen={isShowingSettings} onOpenChange={setIsShowingSettings} />
      {sessionId && session && <DraftAhead slug={slug} session={session} />}
      {sessionId && (
        <ResolveDialog key={sessionId} slug={slug} session={sessionId} branch={branch} conflicts={conflicts} isOpen={isResolving} onClose={() => setIsResolving(false)} />
      )}
      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(isOpen) => !isOpen && setDeleting(null)}
        title={`Delete ${nameOf(deleting ?? '')}?`}
        description={`It goes for everyone editing now, and from ${branch} when you commit.`}
        confirm="Delete file"
        onConfirm={async () => {
          if (deleting && (await change(`Couldn't delete ${deleting}`, (id) => deleteFile(slug, id, deleting)))) tabs.close(deleting)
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
