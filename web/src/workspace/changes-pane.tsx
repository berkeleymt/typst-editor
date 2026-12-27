import { type Ref, type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useState } from 'react'

import type * as Y from 'yjs'

import type { SessionView } from '@/lib/api'
import { type BufferFile, liveTextOf, unixLines } from '@/lib/diff-buffer'
import { type FileRef, idAt } from '@/lib/file-ids'
import type { SessionSocket } from '@/lib/live'
import type { Jumps } from '@/lib/jumps'
import type { FileMark } from '@/lib/marks'
import type { SavedView } from '@/lib/tabs'
import { inTreeOrder } from '@/lib/tree'
import { typstLanguages } from '@/lsp/client'
import { DiffBuffer, type DiffBufferHandle } from '@/ui/diff-buffer'
import { EmptyState } from '@/ui/feedback'
import { ImageDiff } from '@/ui/image-diff'
import { ChangesHeader } from './changes-header'
import type { CommitProps } from './changes-panel'
import { useKeptOpen, useLiveFile, useUser } from './source'
import { uncommittedPaths, useFileChange } from './use-file-change'

/** The file last asked for. A new object brings it back after scrolling away, unless the tab itself was opened, which is then as it was left. */
export type Jump = FileRef & { isTab?: boolean }

type Props = {
  slug: string
  session: SessionView
  socket: SessionSocket
  editor: Ref<DiffBufferHandle>
  jump: Jump
  /** For the menu that commits. */
  commitPanel: Omit<CommitProps, 'session' | 'autoFocus' | 'flush'>
  savedView: SavedView
  /** What is wrong in any file. */
  marks: FileMark[]
  vimKeys: boolean
  relativeNumbers: boolean
  jumps?: { list: Jumps; key: string; tab?: string }
  onVimMode: (mode: string) => void
  /** This person changed something here. */
  onEdit: () => void
  /** Opens a file by itself. */
  onOpen: (path: string) => void
  hrefOf: (path: string) => string
  /** Reports the live text of the file that was edited last, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
}

type Loaded = Map<string, BufferFile>

/** Files edited since `base`; earlier ones are cleared on the next commit. */
const since = (edited: { files: string[]; base: string }, base: string) => (edited.base === base ? edited.files : [])

/** Everything that isn't committed, as one text in the editor's place. */
export function ChangesPane({ slug, session, socket, editor, jump, commitPanel, savedView, marks, vimKeys, relativeNumbers, jumps, onVimMode, onEdit, onOpen, hrefOf, onLiveText }: Props) {
  const user = useUser()
  const [language] = useState(() => typstLanguages(slug, session.id))
  const [loaded, setLoaded] = useState<Loaded>(new Map())
  // The ids of the files edited here, the last one at the end. They stay until the next commit even without changes, so that none goes away while someone types in it or can still undo.
  const [edited, setEdited] = useState<{ files: string[]; base: string }>({ files: [], base: '' })
  const kept = since(edited, session.base_commit).flatMap((id) => session.files.find((f) => f.id === id)?.path ?? [])
  const last = kept.at(-1)
  const uncommitted = uncommittedPaths(session)
  const list = inTreeOrder([...new Set([...uncommitted, ...kept])]).join('\n')
  const paths = useMemo(() => (list ? list.split('\n') : []), [list])
  const files = useMemo((): BufferFile[] => paths.map((path) => loaded.get(path) ?? { path, kind: 'note', note: 'Loading…', isLoading: true }), [paths, loaded])

  const editedFile = files.find((f) => f.path === last)
  const text = editedFile && liveTextOf(editedFile)
  useEffect(() => {
    if (!text || last === undefined) return
    onLiveText({ path: last, text })
    return () => onLiveText(null)
  }, [onLiveText, last, text])

  const base = session.base_commit
  const edit = useCallback(
    (files: string[]) =>
      setEdited((old) => {
        const before = since(old, base)
        const isSame = files.length === 1 && before.at(-1) === files[0]
        return isSame ? old : { files: [...before.filter((id) => !files.includes(id)), ...files], base }
      }),
    [base],
  )

  if (paths.length === 0) return <EmptyState title="No changes">Nothing here is waiting to be committed.</EmptyState>
  return (
    <>
      {paths.map((path) => (
        <LoadedFile key={path} slug={slug} session={session} socket={socket} path={path} isKept={kept.includes(path)} onLoaded={setLoaded} />
      ))}
      <ChangesHeader session={session} counts={uncommitted.flatMap((path) => loaded.get(path)?.counts ?? [])} panel={commitPanel} />
      <DiffBuffer
        label="Uncommitted changes"
        handle={editor}
        files={files}
        jump={jump.isTab ? undefined : jump}
        savedView={savedView}
        marks={marks}
        user={user}
        language={language}
        vimKeys={vimKeys}
        relativeNumbers={relativeNumbers}
        jumps={jumps}
        onEdit={(paths) => {
          onEdit()
          edit(paths.flatMap((path) => idAt(session, path) ?? []))
        }}
        onVimMode={onVimMode}
        linkTo={({ path, canEdit }) => (canEdit ? { label: 'Edit file', href: hrefOf(path), follow: () => onOpen(path) } : null)}
        below={({ path, images }) => images && <ImageDiff path={path} {...images} />}
      />
    </>
  )
}

type FileProps = {
  slug: string
  session: SessionView
  socket: SessionSocket
  path: string
  /** It was edited here, so its text stays even without changes. */
  isKept: boolean
  onLoaded: Dispatch<SetStateAction<Loaded>>
}

/** Reads one file for the text; draws nothing itself. */
function LoadedFile({ slug, session, socket, path, isKept, onLoaded }: FileProps) {
  const { change, before: savedBefore, after: savedAfter, counts, images, isUnchanged, isBinary, error } = useFileChange(slug, session, path, { withImages: true })
  // Undo still works after leaving and coming back.
  const current = session.files.find((f) => f.path === path)
  useKeptOpen(socket, isKept ? current?.id : undefined, path)
  // The editor and the shared text have no carriage returns.
  const [before, after] = [savedBefore, savedAfter].map((text) => text && unixLines(text))
  const isSameButEndings = before === after && savedBefore !== savedAfter
  const from = change?.kind === 'renamed' ? change.from : undefined
  const canEdit = !!current
  const blob = current?.blob
  const message = error?.message

  const canType = canEdit && !images && !isBinary && before !== undefined && after !== undefined
  const { live } = useLiveFile(socket, { id: canType ? current.id : undefined, path })
  const { base_commit } = session
  const kind = change?.kind
  const status: BufferFile['status'] = kind === 'added' ? 'Added' : kind === 'deleted' ? 'Deleted' : undefined

  const read = useCallback((): BufferFile => {
    const id = { path: from ?? path, commit: base_commit }
    const file = { path, from, counts, canEdit, status }
    const noted = (note: string): BufferFile => ({ ...file, kind: 'note', note, id })
    if (message) return noted(`Couldn't load this file: ${message}`)
    if (from && isUnchanged && !isKept) return noted('Moved without other changes.')
    // The empty line is the space below them.
    if (images) return { ...noted(''), images }
    if (isBinary) return noted("This isn't a text file, so its changes can't be shown here.")
    if (before === undefined || after === undefined) return { ...noted('Loading…'), isLoading: true }
    if (before === after && after !== '' && !isKept) return noted(isSameButEndings ? 'Only the line endings changed.' : 'Moved without other changes.')
    if (before === '' && after === '' && !live) return noted('This file is empty.')
    const old = { id, text: before }
    if (kind === 'deleted') return { ...file, kind, before: old }
    const isLoading = !live
    // Until it is connected, the text saved last is there to read.
    const now = live ? { ...live, excerpts: 'all' as const } : { id: { path, blob: blob ?? '' }, text: after, excerpts: 'all' as const }
    return kind === 'added' ? { ...file, kind, now, isLoading } : { ...file, kind: 'changed', before: old, now, isLoading }
  }, [path, from, counts, canEdit, status, images, isUnchanged, isBinary, message, before, after, isSameButEndings, isKept, live, kind, blob, base_commit])

  useEffect(() => onLoaded((old) => new Map(old).set(path, read())), [onLoaded, path, read])
  return null
}
