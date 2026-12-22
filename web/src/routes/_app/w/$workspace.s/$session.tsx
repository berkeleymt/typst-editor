import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { type FormEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react'

import { Editor } from '@/components/editor'
import { FileTree } from '@/components/file-tree'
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
  fileUrl,
  readFile,
  renamePath,
  sessionQuery,
  workspaceQuery,
  writeFile,
} from '@/lib/api'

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

type SaveState = 'saved' | 'unsaved' | 'saving' | 'error'
/** Writes any edits still waiting to be saved. */
type Flush = () => Promise<void>

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i
const VIM_KEY = 'typst-editor:vim'

function SessionPage() {
  const { workspace: slug, session: id } = Route.useParams()
  const { file } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const queryClient = useQueryClient()
  const { data: workspace } = useSuspenseQuery(workspaceQuery(slug))
  const { data: session } = useSuspenseQuery(sessionQuery(slug, id))
  const canEdit = workspace.role !== 'view'

  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [vimMode, setVimMode] = useState(() => localStorage.getItem(VIM_KEY) === 'on')
  const [committing, setCommitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const flushRef = useRef<Flush>(async () => {})

  const refresh = useCallback(() => queryClient.invalidateQueries(sessionQuery(slug, id)), [queryClient, slug, id])
  const open = (path: string | undefined) => navigate({ search: { file: path }, replace: !file })

  /** Runs a file operation, then reloads the tree; failures show above the editor. */
  async function change(operation: () => Promise<unknown>) {
    setError(null)
    try {
      await flushRef.current()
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

  const exists = file && session.files.some((f) => f.path === file)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-3 border-b px-3 text-sm">
        <Link to="/w/$workspace" params={{ workspace: slug }} className="text-muted-foreground hover:text-foreground">
          {workspace.name}
        </Link>
        <span className="text-muted-foreground">/</span>
        <span className="truncate font-medium">{session.title}</span>
        <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
          {saveState === 'saving' && 'Saving…'}
          {saveState === 'unsaved' && 'Unsaved changes'}
          {saveState === 'error' && <span className="text-destructive">Couldn't save; retrying on your next edit</span>}
          {saveState === 'saved' && exists && 'Saved'}
        </span>
        <Button variant="ghost" size="sm" onClick={toggleVim} aria-pressed={vimMode}>
          Vim {vimMode ? 'on' : 'off'}
        </Button>
        {canEdit && (
          <Button size="sm" disabled={session.changes.length === 0 && saveState === 'saved'} onClick={() => setCommitting(true)}>
            Commit{session.changes.length > 0 && ` (${session.changes.length})`}
          </Button>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <aside className="w-64 shrink-0 border-r">
          <FileTree
            files={session.files}
            changes={session.changes}
            selected={file}
            canEdit={canEdit}
            onSelect={open}
            onCreate={(path) => change(() => writeFile(slug, id, path, '')).then(() => open(path))}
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
        </aside>
        <section className="flex min-w-0 flex-1 flex-col">
          {error && (
            <p role="alert" className="border-b border-destructive/40 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          {exists ? (
            <FilePane
              key={file}
              slug={slug}
              session={id}
              path={file}
              readOnly={!canEdit}
              vimMode={vimMode}
              flushRef={flushRef}
              onSaveState={setSaveState}
              onSaved={refresh}
            />
          ) : (
            <p className="m-auto text-sm text-muted-foreground">
              {file ? `${file} isn't in this session.` : 'Pick a file to start editing.'}
            </p>
          )}
        </section>
      </div>

      {committing && (
        <CommitDialog
          slug={slug}
          session={id}
          title={session.title}
          branch={workspace.default_branch}
          changes={session.changes}
          flushRef={flushRef}
          onClose={() => setCommitting(false)}
        />
      )}
      {canEdit && session.changes.length > 0 && (
        <footer className="flex h-7 shrink-0 items-center justify-end border-t px-3">
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-destructive"
            onClick={async () => {
              if (!window.confirm('Discard this session and every change in it that is not committed?')) return
              await discardSession(slug, id)
              await queryClient.invalidateQueries(workspaceQuery(slug))
              await navigate({ to: '/w/$workspace', params: { workspace: slug } })
            }}
          >
            Discard session
          </button>
        </footer>
      )}
    </div>
  )
}

type FilePaneProps = {
  slug: string
  session: string
  path: string
  readOnly: boolean
  vimMode: boolean
  flushRef: RefObject<Flush>
  onSaveState: (state: SaveState) => void
  onSaved: () => void
}

function FilePane({ slug, session, path, readOnly, vimMode, flushRef, onSaveState, onSaved }: FilePaneProps) {
  const isImage = IMAGE.test(path)
  const { data, error } = useQuery({
    queryKey: ['file', slug, session, path],
    queryFn: async () => {
      const bytes = await readFile(slug, session, path)
      try {
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      } catch {
        return { text: null }
      }
    },
    enabled: !isImage,
    // The editor owns the text once loaded; reopening the file reads it again.
    staleTime: Infinity,
    gcTime: 0,
  })

  const pending = useRef<string | null>(null)
  const timer = useRef<number>(undefined)
  const saving = useRef<Promise<void>>(Promise.resolve())

  const save = useCallback((): Promise<void> => {
    window.clearTimeout(timer.current)
    saving.current = saving.current.then(async () => {
      const text = pending.current
      if (text === null) return
      pending.current = null
      onSaveState('saving')
      try {
        await writeFile(slug, session, path, text)
        if (pending.current === null) onSaveState('saved')
        onSaved()
      } catch {
        // Keep the text so the next edit, or a commit, tries again.
        pending.current ??= text
        onSaveState('error')
      }
    })
    return saving.current
  }, [slug, session, path, onSaveState, onSaved])

  useEffect(() => {
    flushRef.current = save
    onSaveState('saved')
    return () => {
      // Leaving the file: write what's left.
      void save()
      flushRef.current = async () => {}
    }
  }, [flushRef, save, onSaveState])

  if (isImage) {
    return (
      <div className="grid flex-1 place-items-center overflow-auto p-6">
        <img src={fileUrl(slug, session, path)} alt={path} className="max-h-full max-w-full" />
      </div>
    )
  }
  if (error) return <p className="m-auto text-sm text-destructive">Couldn't open {path}.</p>
  if (!data) return null
  if (data.text === null) {
    return <p className="m-auto text-sm text-muted-foreground">{path} isn't a text file, so it can't be edited here.</p>
  }

  return (
    <Editor
      initial={data.text}
      readOnly={readOnly}
      vimMode={vimMode}
      onChange={(text) => {
        pending.current = text
        onSaveState('unsaved')
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(save, 700)
      }}
    />
  )
}

type CommitDialogProps = {
  slug: string
  session: string
  title: string
  branch: string
  changes: ChangedFile[]
  flushRef: RefObject<Flush>
  onClose: () => void
}

function CommitDialog({ slug, session, title, branch, changes, flushRef, onClose }: CommitDialogProps) {
  const queryClient = useQueryClient()
  const [message, setMessage] = useState(title)

  const commit = useMutation({
    mutationFn: async () => {
      await flushRef.current()
      return commitSession(slug, session, message)
    },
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
