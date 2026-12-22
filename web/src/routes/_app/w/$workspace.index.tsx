import * as stylex from '@stylexjs/stylex'
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { type ComponentProps, useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from 'react'
import type * as Y from 'yjs'

import { ResolveDialog } from '@/components/resolve-dialog'
import {
  ApiError,
  commitUrl,
  deleteFile,
  fileUrlAt,
  jumpToPage,
  jumpToSource,
  mainQuery,
  meQuery,
  type PagePlace,
  pdfUrl,
  prepareJumps,
  renamePath,
  searchQuery,
  sessionQuery,
  sessionUrl,
  type SourcePlace,
  startSession,
  workspaceQuery,
  writeFile,
} from '@/lib/api'
import { HistoryList } from '@/history/history-list'
import { HistoryPane } from '@/history/history-pane'
import { useHistory } from '@/history/use-history'
import { type Command, useCommands } from '@/lib/commands'
import { rememberEditing, wasEditing } from '@/lib/editing'
import type { HistoryFilter } from '@/lib/history'
import { hasUnsentEdits, keepUnsentTexts, type Present } from '@/lib/live'
import { announceTyping } from '@/lib/quiet'
import { useStoredSwitch } from '@/lib/use-stored-switch'
import { updateLanguage } from '@/lsp/client'
import { Preview } from '@/preview/preview'
import { filesWithErrors, marksIn, type Problem } from '@/preview/problems'
import { People } from '@/ui/avatar'
import { Button, IconButton, IconToggle } from '@/ui/button'
import { Switch } from '@/ui/choice'
import { ConfirmDialog } from '@/ui/dialog'
import { Banner, EmptyState, Spinner } from '@/ui/feedback'
import { FileTabs } from '@/ui/file-tabs'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { BarGroup, Frame, Where } from '@/ui/frame'
import { ChevronLeft, Collapse, Download, Expand, Eye, FileText, GitCommitHorizontal, History, Lock, MoreHorizontal, PanelLeft, PanelRight, Pencil, Pin, Search, Settings } from '@/ui/icons'
import { Menu } from '@/ui/menu'
import { Palette } from '@/ui/palette'
import { Pane, PaneHeader, ResizeHandle } from '@/ui/pane'
import type { Person } from '@/ui/person'
import { Popover } from '@/ui/popover'
import { Problems, StatusBar, StatusItem, StatusSpace, SyncStatus, VimMode } from '@/ui/status-bar'
import { toast } from '@/ui/toast'
import { color, radius } from '../../../ui/tokens.stylex'
import { ChangePane } from '@/workspace/change-pane'
import { ChangesPanel, type CommitForm, emptyForm } from '@/workspace/changes-panel'
import { Cursor } from '@/workspace/cursor'
import { useSession } from '@/workspace/held-session'
import { CommittedSource, ImageView, isImage, LiveSource, useKeptOpen } from '@/workspace/source'
import { SideSwitch } from '@/workspace/side-switch'
import { movedPath, useFileTabs } from '@/workspace/use-file-tabs'
import { WorkspaceSettings } from '@/workspace/workspace-settings'

const styles = stylex.create({
  tabRow: { display: 'flex', height: 38, flexShrink: 0, backgroundColor: color.strip },
  tabActions: { display: 'flex', alignItems: 'center', gap: 2, paddingInline: 6, borderBottomWidth: 1, borderColor: color.line },
  rule: { width: 1, height: 16, marginInline: 4, backgroundColor: color.line },
  source: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: color.panel },
  readOnly: { display: 'flex', alignItems: 'center', gap: 5, height: 30, paddingInline: 9, borderRadius: radius.control, backgroundColor: color.pressed, color: color.ink2, fontWeight: 500, whiteSpace: 'nowrap' },
  settings: { display: 'flex', flexDirection: 'column', gap: 10 },
  then: { display: 'flex', alignItems: 'center', gap: 4 },
  loading: { display: 'grid', placeItems: 'center', flexGrow: 1, color: color.ink3 },
})

type Search = HistoryFilter & {
  file?: string
  /** The entry open in the history, or `latest`; not there while the history is closed. */
  history?: string
  /** The file whose changes are open, or `all`; not there while the changes are closed. */
  changes?: string
  /** The file open as it was in that version. */
  old?: string
}

const word = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

export const Route = createFileRoute('/_app/w/$workspace/')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    file: word(search.file),
    // An id of only digits is read as a number.
    history: typeof search.history === 'number' ? String(search.history) : word(search.history),
    changes: word(search.changes),
    old: word(search.old),
    path: word(search.path),
    folder: word(search.folder),
    person: word(search.person),
    author: word(search.author),
  }),
  loader: async ({ context: { queryClient }, params: { workspace: slug } }) => {
    const workspace = await queryClient.ensureQueryData(workspaceQuery(slug))
    const session = wasEditing(slug) && workspace.role !== 'view' ? workspace.sessions[0] : undefined
    await (session ? queryClient.ensureQueryData(sessionQuery(slug, session.id)) : queryClient.ensureQueryData(mainQuery(slug)))
  },
  component: WorkspacePage,
})

const nameOf = (path: string) => path.split('/').at(-1)!
const failed = (title: string, e: unknown) => toast({ tone: 'bad', title, detail: e instanceof Error ? e.message : String(e) })
const never = () => () => {}
const nobody: Present[] = []
/** The file tree doesn't offer these when it can't edit. */
const ignore = () => {}

/** The workspace's files: the default branch, read only, until Edit joins the session everyone edits in. */
function WorkspacePage() {
  const { workspace: slug } = Route.useParams()
  // Nothing that is open in one workspace carries over to another.
  return <Workspace key={slug} slug={slug} />
}

function Workspace({ slug }: { slug: string }) {
  const { file, history: openEntry, changes: openChange, ...inHistory } = Route.useSearch()
  const isHistory = openEntry !== undefined
  const navigate = useNavigate({ from: Route.fullPath })
  const queryClient = useQueryClient()
  const { data: workspace, error: refused } = useSuspenseQuery(workspaceQuery(slug))
  const branch = workspace.default_branch
  const canEdit = workspace.role !== 'view'

  const [isEditing, setIsEditing] = useState(() => wasEditing(slug))
  const sessionId = (canEdit && isEditing && workspace.sessions[0]?.id) || null
  const { data: session } = useQuery({ ...sessionQuery(slug, sessionId ?? ''), enabled: sessionId !== null })
  const { data: main } = useQuery({ ...mainQuery(slug), enabled: sessionId === null })
  const files = (sessionId ? session : main)?.files
  const at = sessionId ? sessionUrl(slug, sessionId) : main && commitUrl(slug, main.commit)

  const isChanges = openChange !== undefined && !isHistory && sessionId !== null
  /** The file whose changes are in the editor's place. */
  const compared = isChanges && openChange !== 'all' ? openChange : null

  const socket = useSession(sessionId)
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
  const isUnsaved = useSyncExternalStore(socket?.subscribe ?? never, () => socket?.unsaved ?? false)

  const [cursor] = useState(() => new Cursor())
  const [goTo, setGoTo] = useState<SourcePlace | null>(null)
  const [reveal, setReveal] = useState<PagePlace | null>(null)
  const [liveText, setLiveText] = useState<{ path: string; text: Y.Text } | null>(null)

  const [isTreeShown, setIsTreeShown] = useState(true)
  const [treeWidth, setTreeWidth] = useState(232)
  const [previewWidth, setPreviewWidth] = useState(() => Math.max(320, Math.round(window.innerWidth * 0.38)))
  const [view, setView] = useState<'write' | 'split' | 'read'>('split')
  const [problems, setProblems] = useState<Problem[]>([])

  const [vim, setVim] = useStoredSwitch('typst-editor:vim')
  const [relative, setRelative] = useStoredSwitch('typst-editor:relative-numbers')
  const [vimMode, setVimMode] = useState('normal')

  const [palette, setPalette] = useState<'files' | 'commands' | null>(null)
  function openPalette(mode: 'files' | 'commands') {
    announceTyping()
    setPalette(mode)
  }
  // Kept here, so that a look at the files doesn't lose what was typed.
  const [commitForm, setCommitForm] = useState<CommitForm>(emptyForm)
  const [isMessageFocused, setIsMessageFocused] = useState(false)
  const [isResolving, setIsResolving] = useState(false)
  const [isShowingSettings, setIsShowingSettings] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)

  const show = (path: string | undefined) => {
    // A jump is for one visit; opening another file by hand forgets it.
    setGoTo((jump) => (jump?.path === path ? jump : null))
    void navigate({ search: { file: path, changes: isChanges ? 'all' : undefined }, replace: !file && !isHistory && !compared })
  }
  const tabs = useFileTabs(slug, file, show)
  /** For when the editor comes back: the cursor is then where it was. */
  function keepPlace() {
    if (file && !isHistory && !compared) setGoTo({ path: file, ...cursor.get() })
  }
  function showChanges(path = 'all') {
    if (isHistory || path !== 'all') keepPlace()
    if (path !== 'all' && view === 'read') setView('split')
    setIsTreeShown(true)
    void navigate({ search: { file, changes: path }, replace: !!compared })
  }
  function startCommit() {
    setIsMessageFocused(true)
    showChanges(compared ?? 'all')
  }
  function showHistory(path?: string) {
    keepPlace()
    if (view === 'read') setView('split')
    setIsTreeShown(true)
    void navigate({ search: { file, history: 'latest', path } })
  }
  const closeHistory = () => void navigate({ search: { file } })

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
  useKeptOpen(socket, exists && !isImage(file) ? file : undefined)

  // The preview follows the open file unless it is kept on one.
  const pinKey = `typst-editor:main:${slug}`
  // A renamed file has its new name only here until it is committed, so its earlier ones are kept too.
  const [pinned, setPinned] = useState(() => localStorage.getItem(pinKey)?.split('\n') ?? [])
  const compiled = pinned.find(has) || (exists && file.endsWith('.typ') && file) || (has('main.typ') && 'main.typ') || null
  const history = useHistory({
    slug,
    place: isHistory ? { ...inHistory, entry: openEntry === 'latest' ? undefined : openEntry } : null,
    head: (sessionId ? session?.base_commit : main?.commit) ?? undefined,
    pinned,
    file,
    onChange: ({ entry, ...place }) => void navigate({ search: { file, history: entry ?? 'latest', ...place }, replace: true }),
  })
  // Until an old version's files are here, the pages from before stay.
  const old = isHistory ? history.version : undefined
  const preview = old
    ? { at: commitUrl(slug, old.commit), files: old.files, version: old.commit, main: history.main ?? null }
    : { at, files, version: sessionId ?? 'committed', main: compiled }
  const isSavedCopy = isHistory && history.entry?.kind === 'saved'
  const hasPages = preview.main !== null && !isSavedCopy && !(isHistory && history.versionError)
  const isPreviewShown = view !== 'write' && hasPages
  const isSourceShown = view !== 'read' || !hasPages
  const shown = isHistory ? null : compared ? (has(compared) ? compared : null) : isSourceShown ? (exists ? file : null) : compiled
  useEffect(() => socket?.lookAt(shown), [socket, shown])
  function pin(next: string[]) {
    if (next.length > 0) localStorage.setItem(pinKey, next.join('\n'))
    else localStorage.removeItem(pinKey)
    setPinned(next)
  }
  /** Tabs and the pinned preview follow a file, or a folder's files, to a new name. */
  function moved(from: string, to: string) {
    tabs.moved(from, to)
    const path = pinned.find(has)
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
  function togglePin() {
    pin(pinned.length > 0 || !preview.main ? [] : [preview.main])
  }

  // After every render: the server starts only once a Typst file is on screen,
  // and going to a definition needs the current `show`.
  useEffect(() => {
    if (sessionId && session) updateLanguage(slug, sessionId, { files: session.files, open: show })
  })

  function switchTo(editing: boolean) {
    rememberEditing(slug, editing)
    setIsEditing(editing)
    // The same place as before, now that the editor is a new one.
    if (file) setGoTo({ path: file, ...cursor.get() })
  }
  const edit = useMutation({
    mutationFn: async () => {
      const { id } = await startSession(slug)
      await Promise.all([queryClient.fetchQuery(sessionQuery(slug, id)), queryClient.invalidateQueries(workspaceQuery(slug))])
    },
    onSuccess: () => {
      switchTo(true)
      if (isHistory) closeHistory()
    },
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
    void keepUnsentTexts(id, 'read-only')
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
    if (await change(`Couldn't create ${path}`, (id) => writeFile(slug, id, path, ''))) tabs.openToStay(path)
  }

  async function showInSource(place: PagePlace) {
    if (!preview.main || !preview.at || (isHistory && !old)) return
    const found = await jumpToSource(preview.at, preview.main, place)
    if (found) openAt(found)
  }
  function openAt(place: SourcePlace) {
    if (view === 'read') setView('split')
    if (isHistory) return history.openAt(place)
    setGoTo({ ...place })
    if (place.path !== file || compared) void navigate({ search: { file: place.path, changes: isChanges ? 'all' : undefined } })
  }
  async function showInPreview() {
    if (!compiled || !file || !at) return
    if (view === 'write') setView('split')
    const found = await jumpToPage(at, compiled, { path: file, ...cursor.get() })
    if (found) setReveal(found)
  }
  const exportPdf = () => preview.at && preview.main && window.open(pdfUrl(preview.at, preview.main), '_blank', 'noreferrer')

  const conflicts = useMemo(() => (sessionId ? (session?.conflicts ?? []) : []), [sessionId, session])
  const changes = useMemo(() => {
    const kinds = new Map<string, ChangeKind>()
    if (!sessionId || !session) return kinds
    for (const { path, kind } of session.changes) kinds.set(path, kind)
    for (const { path } of session.conflicts) kinds.set(path, 'conflict')
    return kinds
  }, [sessionId, session])
  const renames = useMemo(
    () => new Map(session?.changes.flatMap(({ path, from }) => (from ? [[path, from] as const] : []))),
    [session],
  )
  // A deleted file stays in the tree, crossed out, until that is committed.
  const treeFiles = useMemo(
    () => [...new Set([...(files ?? []).map((f) => f.path), ...[...changes].filter(([, kind]) => kind === 'deleted').map(([path]) => path)])],
    [files, changes],
  )
  const changedCount = new Set([...changes.keys(), ...(sessionId ? (session?.settled ?? []) : [])]).size
  const canCommit = sessionId !== null && (changedCount > 0 || isUnsaved)

  const commands: Command[] = [
    { id: 'open', title: 'Go to file', shortcut: 'mod+p', ex: ['open'], run: () => openPalette('files') },
    { id: 'commands', title: 'Show all commands', shortcut: 'mod+shift+p', run: () => openPalette('commands') },
    { id: 'edit', title: 'Edit', ex: ['edit'], enabled: canEdit && !sessionId, run: () => edit.mutate() },
    { id: 'commit', title: `Commit to ${branch}`, shortcut: 'mod+s', ex: ['commit', 'w'], enabled: canCommit, run: startCommit },
    { id: 'changes', title: 'Show what changed', enabled: sessionId !== null, run: () => showChanges() },
    { id: 'resolve', title: 'Settle conflicts', enabled: conflicts.length > 0, run: () => setIsResolving(true) },
    { id: 'history', title: 'Show history of this file', ex: ['history'], enabled: exists, run: () => showHistory(file) },
    { id: 'all-history', title: 'Show history of the workspace', run: () => showHistory() },
    { id: 'close-history', title: 'Close the history', enabled: isHistory, run: closeHistory },
    { id: 'reveal', title: 'Show the cursor in the preview', shortcut: 'mod+enter', ex: ['preview'], enabled: !!compiled && exists && !isHistory, run: () => void showInPreview() },
    { id: 'pdf', title: 'Export PDF', ex: ['pdf'], enabled: hasPages, run: () => void exportPdf() },
    { id: 'pin', title: pinned.length > 0 ? 'Preview the open file' : `Keep previewing ${preview.main}`, ex: ['pin'], enabled: hasPages, run: togglePin },
    { id: 'files', title: isTreeShown ? 'Hide the files' : 'Show the files', shortcut: 'mod+b', run: () => setIsTreeShown(!isTreeShown) },
    { id: 'close', title: 'Close this file', ex: ['q', 'quit', 'wq', 'x'], enabled: isHistory || !!compared || !!file, run: () => (isHistory ? closeHistory() : compared ? showChanges() : file && tabs.close(file)) },
    { id: 'vim', title: vim ? 'Turn vim keys off' : 'Turn vim keys on', run: () => setVim(!vim) },
    { id: 'stop', title: 'Stop editing', enabled: !!sessionId, run: () => switchTo(false) },
  ]
  useCommands(commands)

  const marks = useMemo(() => marksIn(problems, isHistory ? history.old : file), [problems, isHistory, history.old, file])
  const errorFiles = useMemo(() => filesWithErrors(problems), [problems])

  const editorOptions = {
    marks,
    vimKeys: vim,
    relativeNumbers: relative,
    goTo: goTo?.path === file ? goTo : null,
    onCursor: cursor.set,
    onVimMode: setVimMode,
  }

  function source() {
    if (!file) {
      return (
        <EmptyState icon={<FileText size={20} />} title="No file open" action={<Button onPress={() => openPalette('files')}>Find a file</Button>}>
          Pick one on the left.
        </EmptyState>
      )
    }
    if (!exists || !at) {
      return (
        <EmptyState icon={<FileText size={20} />} title={changes.get(file) === 'deleted' ? 'This file was deleted' : 'No such file'}>
          {changes.get(file) === 'deleted' ? `${file} goes from ${branch} when that is committed.` : `${file} isn't in this workspace.`}
        </EmptyState>
      )
    }
    if (isImage(file)) return <ImageView src={fileUrlAt(at, file)} path={file} />
    if (!sessionId) return main && <CommittedSource key={file} {...editorOptions} workspace={slug} commit={main.commit} path={file} readOnly={canEdit ? 'Press Edit to make changes' : 'You can only view this workspace'} />
    return (
      socket &&
      session && (
        <LiveSource
          key={file}
          {...editorOptions}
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

  /** Opens a file, or the workspace, as everyone edits it now. */
  function editNow(path?: string) {
    rememberEditing(slug, true)
    setIsEditing(true)
    void navigate({ to: '/w/$workspace', params: { workspace: slug }, search: { file: path ?? file } })
  }

  const sideSwitch = (
    <SideSwitch
      view={isHistory ? 'history' : isChanges ? 'changes' : 'files'}
      views={sessionId ? ['files', 'changes', 'history'] : ['files', 'history']}
      onChange={(view) => {
        if (view === 'history') return showHistory()
        keepPlace()
        setIsMessageFocused(false)
        if (view === 'changes') showChanges()
        else void navigate({ search: { file } })
      }}
    />
  )

  /** The commits, or the files of the one being browsed. */
  function historySide() {
    if (history.old === undefined) {
      return (
        <>
          <PaneHeader flush bare title={sideSwitch} />
          <HistoryList slug={slug} history={history} />
        </>
      )
    }
    return (
      <FileTree
        key="then"
        title="Files"
        heading={
          <span {...stylex.props(styles.then)}>
            <IconButton label="Back to the history" size="sm" onPress={history.showChanges}>
              <ChevronLeft size={14} />
            </IconButton>
            Files at {openEntry?.slice(0, 7)}
          </span>
        }
        tight
        bare
        files={history.paths}
        selected={history.old}
        errors={errorFiles}
        canEdit={false}
        onSelect={history.open}
        onCreate={ignore}
        onRename={ignore}
        onDelete={ignore}
        onUpload={ignore}
      />
    )
  }

  const extraTab = isHistory
    ? { name: history.entry?.summary ?? 'History', icon: <History size={14} />, onClose: closeHistory }
    : compared
      ? { name: `Changes in ${nameOf(compared)}`, icon: <GitCommitHorizontal size={14} />, onClose: () => showChanges() }
      : undefined

  const bar = (
    <>
      <BarGroup grow>
        <IconToggle plain label={isTreeShown ? 'Hide files' : 'Show files'} keys="mod+b" size="sm" isSelected={isTreeShown} onChange={setIsTreeShown}>
          <PanelLeft size={15} />
        </IconToggle>
        <Where parents={[{ label: 'Workspaces', link: { to: '/' } }]} here={workspace.name} />
      </BarGroup>
      <BarGroup>
        <IconButton label="Find a file" keys="mod+p" size="sm" onPress={() => openPalette('files')}>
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
            <Settings size={15} />
          </IconButton>
        </Popover>
        <Menu
          label="More"
          align="end"
          entries={[
            { label: 'History', icon: <History size={14} />, run: () => showHistory() },
            { label: 'Export PDF', icon: <Download size={14} />, disabled: !hasPages, run: () => void exportPdf() },
            ...(sessionId ? ['separator' as const, { label: 'Stop editing', icon: <Eye size={14} />, run: () => switchTo(false) }] : []),
            ...(workspace.role === 'admin'
              ? ['separator' as const, { label: 'Workspace settings…', icon: <Settings size={14} />, run: () => setIsShowingSettings(true) }]
              : []),
          ]}
        >
          <IconButton label="More" size="sm">
            <MoreHorizontal size={15} />
          </IconButton>
        </Menu>
      </BarGroup>
      {others.length > 0 && <People people={others} />}
      {sessionId ? (
        <Button variant="primary" size="sm" isDisabled={!canCommit} onPress={startCommit}>
          <GitCommitHorizontal size={14} />
          Commit{changedCount > 0 && ` ${changedCount}`}
        </Button>
      ) : (
        <>
          <span {...stylex.props(styles.readOnly)}>
            <Lock size={13} />
            Read only
          </span>
          {canEdit && (
            <Button variant="primary" isPending={edit.isPending} onPress={() => edit.mutate()}>
              <Pencil size={15} weight="bold" />
              Edit
            </Button>
          )}
        </>
      )}
    </>
  )

  if (refused instanceof ApiError && (refused.status === 403 || refused.status === 404)) {
    return (
      <EmptyState
        icon={<Lock size={20} />}
        title="You no longer have access"
        action={<Button onPress={() => void navigate({ to: '/' })}>Back to workspaces</Button>}
      >
        Someone took you off {workspace.name}, or it was deleted.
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
                {isHistory ? (
                  historySide()
                ) : isChanges && session ? (
                  <>
                    <PaneHeader flush bare title={sideSwitch} />
                    <ChangesPanel
                      slug={slug}
                      session={session}
                      branch={branch}
                      isSaving={isUnsaved}
                      form={commitForm}
                      onForm={setCommitForm}
                      isMessageFocused={isMessageFocused}
                      selected={compared}
                      onSelect={showChanges}
                      onCommitted={() => compared && showChanges()}
                    />
                  </>
                ) : (
                  <FileTree
                    title="Files"
                    heading={sideSwitch}
                    tight
                    bare
                    files={treeFiles}
                    selected={file}
                    changes={sessionId ? changes : undefined}
                    renames={renames}
                    errors={errorFiles}
                    people={people}
                    canEdit={sessionId !== null}
                    onSelect={show}
                    onKeep={tabs.keep}
                    onCreate={(path) => void createFile(path)}
                    onRename={async (from, to) => {
                      if (await change(`Couldn't rename ${from}`, (id) => renamePath(slug, id, from, to))) moved(from, to)
                    }}
                    onDelete={setDeleting}
                    onUpload={(dir, uploads) =>
                      void change("Couldn't upload", (id) =>
                        Promise.all(uploads.map((f) => writeFile(slug, id, dir ? `${dir}/${f.name}` : f.name, f))),
                      )
                    }
                  />
                )}
              </Pane>
              <ResizeHandle label="Resize files" side="left" width={treeWidth} min={150} max={420} onResize={setTreeWidth} />
            </>
          )
        }
        status={
          <StatusBar flush bare>
            {vim && !isHistory && !compared && file && exists && !isImage(file) && <VimMode mode={vimMode} />}
            {sessionId ? (
              <>
                <SyncStatus state={connection === 'offline' || connection === 'signed-out' ? connection : connection !== 'connected' ? 'connecting' : isUnsaved ? 'saving' : 'saved'} />
                {connection === 'signed-out' && (
                  <StatusItem onPress={() => window.location.assign(`/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`)}>
                    Sign in
                  </StatusItem>
                )}
              </>
            ) : (
              !isHistory && <StatusItem>The latest {branch}</StatusItem>
            )}
            <Problems problems={isSavedCopy ? [] : problems} onOpen={({ place }) => place && openAt(place)} />
            <StatusSpace />
            {sessionId && !isHistory && !compared && exists && !isImage(file) && <CursorPlace cursor={cursor} />}
          </StatusBar>
        }
      >
        {isSourceShown && (
          <Pane>
            <div {...stylex.props(styles.tabRow)}>
              <FileTabs paths={tabs.paths} selected={file} passing={tabs.passing} changed={new Set(changes.keys())} onKeep={tabs.keep} onSelect={show} onClose={tabs.close} extra={extraTab} />
              <div {...stylex.props(styles.tabActions)}>
                <IconButton label="File history" size="sm" isDisabled={!exists} onPress={() => showHistory(file)}>
                  <History size={15} />
                </IconButton>
                <span {...stylex.props(styles.rule)} />
                <IconToggle plain label={view === 'split' ? 'Hide preview' : 'Show preview'} size="sm" isDisabled={!hasPages && !isSavedCopy} isSelected={isPreviewShown || (isSavedCopy && view === 'split')} onChange={(isOn) => setView(isOn ? 'split' : 'write')}>
                  <PanelRight size={15} />
                </IconToggle>
              </div>
            </div>
            {conflicts.length > 0 && !isHistory && !compared && (
              <Banner
                tone="warn"
                action={
                  <Button size="sm" onPress={() => setIsResolving(true)}>
                    Resolve
                  </Button>
                }
              >
                {conflicts.length === 1 ? `${nameOf(conflicts[0].path)} was` : `${conflicts.length} files were`} also changed on {branch}. Settle{' '}
                {conflicts.length === 1 ? 'it' : 'them'} before committing.
              </Banner>
            )}
            <div {...stylex.props(styles.source)}>
              {isHistory ? (
                <HistoryPane slug={slug} history={history} editor={{ marks, vimKeys: vim, relativeNumbers: relative }} onEdit={editNow} />
              ) : compared && session ? (
                <ChangePane key={compared} slug={slug} session={session} path={compared} onEdit={has(compared) ? () => show(compared) : undefined} />
              ) : (
                source()
              )}
            </div>
          </Pane>
        )}
        {(isPreviewShown || isSavedCopy) && view !== 'write' && isSourceShown && (
          <ResizeHandle divider label="Resize preview" side="right" width={previewWidth} min={260} max={1100} onResize={setPreviewWidth} />
        )}
        {isSavedCopy && view !== 'write' && (
          <Pane width={previewWidth}>
            <PaneHeader flush tinted title="Preview" />
            <EmptyState title="No preview">A saved copy is one file's text, not a version of the whole workspace.</EmptyState>
          </Pane>
        )}
        {preview.main && preview.files && (
          <>
            <Pane width={isSourceShown ? previewWidth : undefined} hidden={!isPreviewShown}>
              <Preview
                filesUrl={`${preview.at}/files`}
                version={preview.version}
                files={preview.files}
                main={preview.main}
                at={old?.commit.slice(0, 7)}
                live={sessionId && !old ? liveText : null}
                onClickPage={(place) => void showInSource(place)}
                onEnterPages={() => void (preview.at && preview.main && prepareJumps(preview.at, preview.main))}
                reveal={reveal}
                onProblems={setProblems}
                actions={
                  <>
                    <IconToggle label="Keep previewing this file" size="sm" isSelected={pinned.length > 0} onChange={togglePin}>
                      <Pin size={14} />
                    </IconToggle>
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
        onOpenLine={(path, line, column) => openAt({ path, line, column })}
        onCreateFile={sessionId ? (path) => void createFile(path) : undefined}
        onClose={() => setPalette(null)}
      />
      <WorkspaceSettings workspace={workspace} isOpen={isShowingSettings} onOpenChange={setIsShowingSettings} />
      {isResolving && sessionId && (
        <ResolveDialog slug={slug} session={sessionId} branch={branch} conflicts={conflicts} onClose={() => setIsResolving(false)} />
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
