import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import type * as Y from 'yjs'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { Editor } from '@/components/editor'
import { FileTree } from '@/components/file-tree'
import { HistoryDialog } from '@/components/history-dialog'
import { Palette } from '@/components/palette'
import { Search } from '@/components/search'
import { ResolveDialog } from '@/components/resolve-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  ApiError,
  type ChangedFile,
  commitSession,
  deleteFile,
  discardSession,
  filesUrl,
  fileUrl,
  jumpToPage,
  jumpToSource,
  meQuery,
  type PagePlace,
  pdfUrl,
  type SourcePlace,
  renamePath,
  sessionQuery,
  workspaceQuery,
  writeFile,
} from '@/lib/api'
import { type Command, useCommands } from '@/lib/commands'
import { typstLanguage, updateLanguage } from '@/lsp/client'
import { type LiveFile, SessionSocket, userColor } from '@/lib/live'
import { useResource } from '@/lib/use-resource'
import { Preview } from '@/preview/preview'

type Search = { file?: string }

export const Route = createFileRoute('/_app/w/$workspace/s/$session')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    file: typeof search.file === 'string' ? search.file : undefined,
  }),
  loader: ({ context, params }) =>
    Promise.all([
      context.queryClient.ensureQueryData(workspaceQuery(params.workspace)),
      context.queryClient.ensureQueryData(sessionQuery(params.workspace, params.session)),
    ]),
  component: SessionPage,
})

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i
const VIM_KEY = 'typst-editor:vim'
const mainKey = (session: string) => `typst-editor:main:${session}`

function SessionPage() {
  const { workspace: slug, session: id } = Route.useParams()
  const { file } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const queryClient = useQueryClient()
  const { data: workspace } = useSuspenseQuery(workspaceQuery(slug))
  const { data: session } = useSuspenseQuery(sessionQuery(slug, id))
  const canEdit = workspace.role !== 'view'

  const [vimMode, setVimMode] = useState(() => localStorage.getItem(VIM_KEY) === 'on')
  const [committing, setCommitting] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [showingHistory, setShowingHistory] = useState(false)
  const [palette, setPalette] = useState<'files' | 'commands' | null>(null)
  // Jumping between the source and the preview.
  const [goTo, setGoTo] = useState<SourcePlace | null>(null)
  const [reveal, setReveal] = useState<PagePlace | null>(null)
  const readCursor = useRef<(() => { line: number; column: number }) | null>(null)
  const onCursorReader = useCallback((read: typeof readCursor.current) => {
    readCursor.current = read
  }, [])
  const [liveText, setLiveText] = useState<{ path: string; text: Y.Text } | null>(null)
  // The preview follows the open file unless it is pinned to one.
  const [pinned, setPinned] = useState(() => localStorage.getItem(mainKey(id)))
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(() => queryClient.invalidateQueries(sessionQuery(slug, id)), [queryClient, slug, id])
  const socket = useResource(
    () => new SessionSocket(slug, id, refresh),
    (socket) => socket.close(),
    [slug, id, refresh],
  )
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
  const open = (path: string | undefined) => {
    // A jump is for one visit; opening another file by hand forgets it.
    setGoTo((jump) => (jump?.path === path ? jump : null))
    return navigate({ search: { file: path }, replace: !file })
  }

  /** Runs a file operation, then reloads the tree; failures show above the editor. */
  async function change(operation: () => Promise<unknown>) {
    setError(null)
    try {
      await operation()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    await refresh()
  }

  function toggleVim() {
    setVimMode((on) => {
      localStorage.setItem(VIM_KEY, on ? 'off' : 'on')
      return !on
    })
  }

  async function discard() {
    if (!window.confirm('Discard this session and every change in it that is not committed?')) return
    await discardSession(slug, id)
    await queryClient.invalidateQueries(workspaceQuery(slug))
    await navigate({ to: '/w/$workspace', params: { workspace: slug } })
  }

  const createFile = (path: string) => change(() => writeFile(slug, id, path, '')).then(() => open(path))

  const has = (path: string | null | undefined) => !!path && session.files.some((f) => f.path === path)
  const exists = has(file)
  useKeptOpen(socket, file && exists && !IMAGE.test(file) ? file : undefined)
  const main =
    (has(pinned) && pinned) || (exists && file?.endsWith('.typ') && file) || (has('main.typ') && 'main.typ') || null

  function togglePin() {
    const next = pinned ? null : main
    if (next) localStorage.setItem(mainKey(id), next)
    else localStorage.removeItem(mainKey(id))
    setPinned(next)
  }

  // After every render: the server starts only once a Typst file is on screen,
  // and going to a definition needs the current `open`.
  useEffect(() => updateLanguage(slug, id, { files: session.files, editing: file, open }))

  async function showInSource(place: PagePlace) {
    if (!main) return
    const found = await jumpToSource(slug, id, main, place)
    if (!found) return
    setGoTo(found)
    if (found.path !== file) open(found.path)
  }

  async function showInPreview() {
    const cursor = readCursor.current?.()
    if (!main || !file || !cursor) return
    const found = await jumpToPage(slug, id, main, { path: file, ...cursor })
    if (found) setReveal(found)
  }

  const commands: Command[] = [
    { id: 'open', title: 'Go to file…', shortcut: 'mod+p', ex: ['open'], run: () => setPalette('files') },
    { id: 'commands', title: 'Show all commands', shortcut: 'mod+shift+p', run: () => setPalette('commands') },
    {
      id: 'commit',
      title: `Commit to ${workspace.default_branch}…`,
      shortcut: 'mod+s',
      ex: ['commit', 'w'],
      enabled: canEdit,
      run: () => setCommitting(true),
    },
    {
      id: 'pdf',
      title: 'Export PDF',
      ex: ['pdf'],
      enabled: !!main,
      run: () => window.open(pdfUrl(slug, id, main!), '_blank', 'noreferrer'),
    },
    {
      id: 'history',
      title: 'Show history of this file',
      ex: ['history'],
      enabled: !!file && exists,
      run: () => setShowingHistory(true),
    },
    {
      id: 'pin',
      title: pinned ? 'Unpin the preview' : 'Pin the preview to this file',
      ex: ['pin'],
      enabled: !!main,
      run: togglePin,
    },
    {
      id: 'reveal',
      title: 'Show the cursor in the preview',
      shortcut: 'mod+enter',
      ex: ['preview'],
      enabled: !!main && !!file && exists,
      run: () => void showInPreview(),
    },
    { id: 'close', title: 'Close this file', ex: ['q', 'quit', 'wq', 'x'], enabled: !!file, run: () => void open(undefined) },
    { id: 'vim', title: vimMode ? 'Turn vim keys off' : 'Turn vim keys on', run: toggleVim },
    {
      id: 'resolve',
      title: 'Resolve files changed in both places',
      enabled: canEdit && session.conflicts.length > 0,
      run: () => setResolving(true),
    },
    {
      id: 'leave',
      title: `Back to ${workspace.name}`,
      run: () => void navigate({ to: '/w/$workspace', params: { workspace: slug } }),
    },
    { id: 'discard', title: 'Discard this session…', enabled: canEdit, run: () => void discard() },
  ]
  useCommands(commands)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-3 border-b px-3 text-sm">
        <Link to="/w/$workspace" params={{ workspace: slug }} className="text-muted-foreground hover:text-foreground">
          {workspace.name}
        </Link>
        <span className="text-muted-foreground">/</span>
        <span className="truncate font-medium">{session.title}</span>
        {socket && <SyncStatus socket={socket} />}
        {main && (
          <Button
            variant="ghost"
            size="sm"
            onClick={togglePin}
            aria-pressed={!!pinned}
            title={pinned ? 'The preview stays on this file. Click to follow the open file.' : 'Keep previewing this file while you open others.'}
          >
            {pinned ? `Preview pinned: ${main}` : 'Pin preview'}
          </Button>
        )}
        {file && exists && (
          <Button variant="ghost" size="sm" onClick={() => setShowingHistory(true)}>
            History
          </Button>
        )}
        {main && (
          <Button asChild variant="ghost" size="sm">
            <a href={pdfUrl(slug, id, main)} target="_blank" rel="noreferrer">
              PDF
            </a>
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={toggleVim} aria-pressed={vimMode}>
          Vim {vimMode ? 'on' : 'off'}
        </Button>
        {canEdit && (
          <CommitButton socket={socket} changes={session.changes.length} onClick={() => setCommitting(true)} />
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-64 shrink-0 flex-col border-r">
          <Search
            slug={slug}
            session={id}
            onOpen={(path, line) => {
              setGoTo({ path, line, column: 1 })
              void open(path)
            }}
          />
          <div className="min-h-0 flex-1">
          <FileTree
            files={session.files}
            changes={session.changes}
            selected={file}
            canEdit={canEdit}
            onSelect={open}
            onCreate={createFile}
            onRename={(from, to) =>
              change(() => renamePath(slug, id, from, to)).then(() => {
                // Follow the open file if it, or a folder above it, moved.
                if (file === from) open(to)
                else if (file?.startsWith(`${from}/`)) open(to + file.slice(from.length))
              })
            }
            onDelete={(path) => change(() => deleteFile(slug, id, path)).then(() => {
                if (file === path) open(undefined)
              })}
            onUpload={(dir, files) =>
              change(() => Promise.all(files.map((f) => writeFile(slug, id, dir ? `${dir}/${f.name}` : f.name, f))))
            }
          />
          </div>
        </aside>
        <section className="flex min-w-0 flex-1 flex-col">
          {error && (
            <p role="alert" className="border-b border-destructive/40 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          {session.conflicts.length > 0 && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
            >
              <span>
                {session.conflicts.length === 1
                  ? `${session.conflicts[0].path} was also changed on ${workspace.default_branch}.`
                  : `${session.conflicts.length} files were also changed on ${workspace.default_branch}.`}{' '}
                Settle {session.conflicts.length === 1 ? 'it' : 'them'} before committing.
              </span>
              {canEdit && (
                <Button size="sm" variant="outline" onClick={() => setResolving(true)}>
                  Resolve
                </Button>
              )}
            </div>
          )}
          {file && exists && socket ? (
            <FilePane
              key={file}
              socket={socket}
              workspace={slug}
              session={id}
              path={file}
              readOnly={!canEdit}
              vimMode={vimMode}
              onLiveText={setLiveText}
              goTo={goTo?.path === file ? goTo : null}
              onCursorReader={onCursorReader}
            />
          ) : (
            <p className="m-auto text-sm text-muted-foreground">
              {file ? `${file} isn't in this session.` : 'Pick a file to start editing.'}
            </p>
          )}
        </section>
        {main && (
          <section className="min-w-0 flex-1 border-l">
            <Preview
              filesUrl={filesUrl(slug, id)}
              files={session.files}
              main={main}
              live={liveText}
              onClickPage={showInSource}
              reveal={reveal}
            />
          </section>
        )}
      </div>

      {palette && (
        <Palette
          mode={palette}
          files={session.files.map((f) => f.path)}
          commands={commands}
          onOpenFile={open}
          onCreateFile={canEdit ? createFile : undefined}
          onClose={() => setPalette(null)}
        />
      )}
      {showingHistory && file && (
        <HistoryDialog
          slug={slug}
          session={id}
          branch={workspace.default_branch}
          path={file}
          canEdit={canEdit}
          onClose={() => setShowingHistory(false)}
        />
      )}
      {resolving && (
        <ResolveDialog
          slug={slug}
          session={id}
          branch={workspace.default_branch}
          conflicts={session.conflicts}
          onClose={() => setResolving(false)}
        />
      )}
      {committing && (
        <CommitDialog
          slug={slug}
          session={id}
          title={session.title}
          branch={workspace.default_branch}
          changes={session.changes}
          onClose={() => setCommitting(false)}
        />
      )}
      {canEdit && session.changes.length > 0 && (
        <footer className="flex h-7 shrink-0 items-center justify-end border-t px-3">
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-destructive"
            onClick={discard}
          >
            Discard session
          </button>
        </footer>
      )}
    </div>
  )
}

function SyncStatus({ socket }: { socket: SessionSocket }) {
  const connection = useSyncExternalStore(socket.subscribe, socket.getConnection)
  const unsaved = useSyncExternalStore(socket.subscribe, socket.getUnsaved)
  return (
    <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
      {connection === 'offline' ? (
        <span className="text-amber-600 dark:text-amber-400">Offline: edits are kept on this device</span>
      ) : connection === 'connecting' ? (
        'Connecting…'
      ) : unsaved ? (
        'Saving…'
      ) : (
        'Saved'
      )}
    </span>
  )
}

function CommitButton({ socket, changes, onClick }: { socket: SessionSocket | null; changes: number; onClick: () => void }) {
  const unsaved = useSyncExternalStore(
    socket?.subscribe ?? (() => () => {}),
    () => socket?.unsaved ?? false,
  )
  return (
    <Button size="sm" disabled={changes === 0 && !unsaved} onClick={onClick}>
      Commit{changes > 0 && ` (${changes})`}
    </Button>
  )
}

type FilePaneProps = {
  socket: SessionSocket
  workspace: string
  session: string
  path: string
  readOnly: boolean
  vimMode: boolean
  /** Reports the file's live text while it is open, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
  goTo: SourcePlace | null
  onCursorReader: (read: (() => { line: number; column: number }) | null) => void
}

function FilePane(props: FilePaneProps) {
  const { socket, path } = props
  if (IMAGE.test(path)) {
    return (
      <div className="grid flex-1 place-items-center overflow-auto p-6">
        <img src={fileUrl(socket.workspace, socket.sessionId, path)} alt={path} className="max-h-full max-w-full" />
      </div>
    )
  }
  return <LivePane {...props} />
}

/** Keeps every file you visit open until you leave the session, so that undo still works when you come back to one. */
function useKeptOpen(socket: SessionSocket | null, path: string | undefined) {
  const kept = useRef(new WeakMap<SessionSocket, Map<string, LiveFile>>())
  useEffect(() => {
    if (!socket || !path) return
    const files = kept.current.get(socket) ?? new Map<string, LiveFile>()
    kept.current.set(socket, files)
    const keep = (path: string) => {
      const file = socket.open(path)
      if (files.get(path) === file) return socket.release(file)
      files.set(path, file)
      const stop = file.subscribe(() => {
        if (file.state !== 'gone' && file.state !== 'moved') return
        // Another file can be made at this path later, or already have its name.
        stop()
        if (files.get(path) === file) files.delete(path)
        if (file.movedTo) keep(file.movedTo)
        socket.release(file)
      })
    }
    keep(path)
  }, [socket, path])
}

function LivePane(props: FilePaneProps) {
  const { socket, workspace, session, path, readOnly, vimMode, onLiveText, goTo, onCursorReader } = props
  // tinymist starts when the first Typst file is opened.
  const language = useMemo(
    () => (path.endsWith('.typ') ? typstLanguage(workspace, session, path) : undefined),
    [workspace, session, path],
  )
  const { data: me } = useSuspenseQuery(meQuery)
  const queryClient = useQueryClient()
  const [moves, setMoves] = useState(0)
  const file = useResource<LiveFile>(
    () => socket.open(path),
    (file) => socket.release(file),
    [socket, path, moves],
  )

  const state = useSyncExternalStore(
    file?.subscribe ?? (() => () => {}),
    () => file?.state ?? 'loading',
  )
  // The file was renamed. If another has its name now, this is still here after the tree is loaded again, and shows that one.
  useEffect(() => {
    if (state !== 'moved') return
    void queryClient.invalidateQueries(sessionQuery(workspace, session)).then(() => setMoves((moves) => moves + 1))
  }, [state, queryClient, workspace, session])
  const text = state === 'ready' ? file?.text : null
  const awareness = state === 'ready' ? file?.awareness : null

  // Your name and colour beside your cursor in other people's editors.
  const user = useMemo(() => {
    const color = userColor(me?.id ?? '')
    return { name: me?.name ?? 'Someone', color, colorLight: `${color}33` }
  }, [me])
  useEffect(() => {
    if (!awareness) return
    awareness.setLocalState({ user })
    // The file may be kept open after this; your cursor isn't in it any more.
    return () => awareness.setLocalState(null)
  }, [awareness, user])
  useEffect(() => {
    if (!text) return
    onLiveText({ path, text })
    return () => onLiveText(null)
  }, [onLiveText, path, text])

  if (state === 'gone') {
    return <p className="m-auto text-sm text-muted-foreground">{path} isn't a text file, so it can't be edited here.</p>
  }
  if (!text || !awareness) return null
  return (
    <Editor
      text={text}
      awareness={awareness}
      readOnly={readOnly}
      vimMode={vimMode}
      language={language}
      goTo={goTo}
      onCursorReader={onCursorReader}
    />
  )
}

type CommitDialogProps = {
  slug: string
  session: string
  title: string
  branch: string
  changes: ChangedFile[]
  onClose: () => void
}

function CommitDialog({ slug, session, title, branch, changes, onClose }: CommitDialogProps) {
  const queryClient = useQueryClient()
  const [message, setMessage] = useState(title)

  const commit = useMutation({
    mutationFn: () => commitSession(slug, session, message),
    onSuccess: () => queryClient.invalidateQueries(sessionQuery(slug, session)),
  })
  const conflicts = commit.error instanceof ApiError ? commit.error.body?.conflicts : undefined

  function submit(e: FormEvent) {
    e.preventDefault()
    commit.mutate()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {commit.isSuccess ? (
          <>
            <DialogHeader>
              <DialogTitle>{commit.data.commit ? `Committed to ${branch}` : 'Nothing to commit'}</DialogTitle>
              <DialogDescription>
                {commit.data.commit ? (
                  <>
                    Commit <span className="font-mono">{commit.data.commit.slice(0, 7)}</span> is on {branch} and pushed.
                  </>
                ) : (
                  `${branch} already has everything in this session.`
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Commit to {branch}</DialogTitle>
              <DialogDescription>
                These changes become one commit on {branch}, authored by you, and are pushed right away.
              </DialogDescription>
            </DialogHeader>
            <ul className="max-h-40 overflow-auto rounded-md border p-2 font-mono text-xs">
              {changes.map((c) => (
                <li key={c.path} className="flex gap-2">
                  <span className="w-16 shrink-0 text-muted-foreground">{c.kind}</span>
                  <span className="truncate">{c.path}</span>
                </li>
              ))}
            </ul>
            <label className="grid gap-1.5 text-sm">
              Message
              <Input value={message} onChange={(e) => setMessage(e.target.value)} autoFocus required />
            </label>
            {commit.error && (
              <div role="alert" className="text-sm text-destructive">
                {conflicts ? (
                  <>
                    <p>Nothing was committed: these files were also changed on {branch} since this session started.</p>
                    <ul className="mt-1 list-disc pl-5 font-mono text-xs">
                      {conflicts.map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p>Couldn't commit: {commit.error.message}</p>
                )}
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={commit.isPending}>
                {commit.isPending ? 'Committing…' : 'Commit'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
