import * as stylex from '@stylexjs/stylex'
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useState } from 'react'

import type * as Y from 'yjs'

import type { SessionView } from '@/lib/api'
import type { BufferFile } from '@/lib/diff-buffer'
import type { SessionSocket } from '@/lib/live'
import type { SavedView } from '@/lib/tabs'
import { inTreeOrder } from '@/lib/tree'
import { LinkButton } from '@/ui/button'
import { DiffBuffer } from '@/ui/diff-buffer'
import { EmptyState } from '@/ui/feedback'
import { ImageDiff } from '@/ui/image-diff'
import { shared } from '@/ui/styles'
import { LineCounts } from './line-counts'
import { useKeptOpen, useLiveFile } from './source'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  title: { display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, fontWeight: 500 },
})

/** The file last asked for. A new object brings it back after scrolling away, unless the tab itself was opened, which is then as it was left. */
export type Jump = { path: string; isTab?: boolean }

type Props = {
  slug: string
  session: SessionView
  socket: SessionSocket
  jump: Jump
  savedView: SavedView
  vimKeys: boolean
  onVimMode: (mode: string) => void
  /** This person changed something here. */
  onEdit: () => void
  /** Opens a file by itself. */
  onOpen: (path: string) => void
  hrefOf: (path: string) => string
  /** Reports the live text of the file that was edited last, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
  /** Someone renamed a file that was edited here. */
  onMoved: (from: string, to: string) => void
}

type Loaded = Map<string, BufferFile>

/** Everything that isn't committed, as one text in the editor's place. */
export function ChangesPane({ slug, session, socket, jump, savedView, vimKeys, onVimMode, onEdit, onOpen, hrefOf, onLiveText, onMoved }: Props) {
  const [loaded, setLoaded] = useState<Loaded>(new Map())
  // The files edited here, the last one at the end. They stay until the next commit even without changes, so that none goes away while someone types in it or can still undo.
  const [edited, setEdited] = useState<{ paths: string[]; base: string }>({ paths: [], base: '' })
  const kept = edited.base === session.base_commit ? edited.paths.filter((path) => session.files.some((f) => f.path === path)) : []
  const last = kept.at(-1)
  const uncommitted = uncommittedPaths(session)
  const list = inTreeOrder([...new Set([...uncommitted, ...kept])]).join('\n')
  const paths = useMemo(() => (list ? list.split('\n') : []), [list])
  const files = useMemo(() => paths.map((path) => loaded.get(path) ?? { path, note: 'Loading…', isLoading: true }), [paths, loaded])

  const editedFile = files.find((f) => f.path === last)
  const text = editedFile && 'live' in editedFile ? editedFile.live : undefined
  useEffect(() => {
    if (!text || last === undefined) return
    onLiveText({ path: last, text })
    return () => onLiveText(null)
  }, [onLiveText, last, text])

  const base = session.base_commit
  const edit = useCallback(
    (paths: string[]) =>
      setEdited((old) => {
        const before = old.base === base ? old.paths : []
        const isSame = before.length > 0 && paths.length === 1 && before.at(-1) === paths[0]
        return isSame ? old : { paths: [...before.filter((path) => !paths.includes(path)), ...paths], base }
      }),
    [base],
  )

  if (paths.length === 0) return <EmptyState title="No changes">Nothing here is waiting to be committed.</EmptyState>
  return (
    <>
      {paths.map((path) => (
        <LoadedFile key={path} slug={slug} session={session} socket={socket} path={path} isKept={kept.includes(path)} onMoved={onMoved} onLoaded={setLoaded} />
      ))}
      <DiffBuffer
        label="Uncommitted changes"
        files={files}
        jump={jump.isTab ? undefined : jump}
        savedView={savedView}
        vimKeys={vimKeys}
        onEdit={(paths) => {
          onEdit()
          edit(paths)
        }}
        onVimMode={onVimMode}
        header={({ path, from, counts, canEdit }) => (
          <>
            <span {...stylex.props(styles.title)}>
              <span {...stylex.props(shared.truncate)}>{from ? `${from} → ${path}` : path}</span>
              {counts && <LineCounts {...counts} />}
            </span>
            {canEdit && (
              <LinkButton size="sm" variant="ghost" aria-label={`Edit file ${path}`} href={hrefOf(path)} onFollow={() => onOpen(path)}>
                Edit file
              </LinkButton>
            )}
          </>
        )}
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
  onMoved: (from: string, to: string) => void
  onLoaded: Dispatch<SetStateAction<Loaded>>
}

const unixLines = (text: string | undefined) => text?.replace(/\r\n?/g, '\n')
const ignore = () => {}

/** Reads one file for the text; draws nothing itself. */
function LoadedFile({ slug, session, socket, path, isKept, onMoved, onLoaded }: FileProps) {
  const { change, before: savedBefore, after: savedAfter, counts, images, isUnchanged, isBinary, error } = useFileChange(slug, session, path, { withImages: true })
  // Undo still works after leaving and coming back.
  useKeptOpen(socket, isKept ? path : undefined, onMoved)
  // The editor and the shared text have no carriage returns.
  const [before, after] = [unixLines(savedBefore), unixLines(savedAfter)]
  const isSameButEndings = before === after && savedBefore !== savedAfter
  const from = change?.kind === 'renamed' ? change.from : undefined
  const canEdit = session.files.some((f) => f.path === path)
  const message = error?.message

  const canType = canEdit && !images && !isBinary && before !== undefined && after !== undefined
  const { file, state } = useLiveFile(socket, canType ? path : null, ignore)
  const live = state === 'ready' ? (file?.text ?? undefined) : undefined
  const document = live && (file?.docId ?? undefined)
  const { base_commit } = session

  const read = useCallback((): BufferFile => {
    const file = { path, from, counts, canEdit, base: { path: from ?? path, commit: base_commit } }
    if (message) return { ...file, note: `Couldn't load this file: ${message}` }
    if (from && isUnchanged && !isKept) return { ...file, note: 'Moved without other changes.' }
    // The empty line is the space below them.
    if (images) return { ...file, images, note: '' }
    if (isBinary) return { ...file, note: "This isn't a text file, so its changes can't be shown here." }
    if (before === undefined || after === undefined) return { ...file, note: 'Loading…', isLoading: true }
    if (before === after && after !== '' && !isKept) return { ...file, note: isSameButEndings ? 'Only the line endings changed.' : 'Moved without other changes.' }
    if (before === '' && after === '' && !live) return { ...file, note: 'This file is empty.' }
    if (!counts && !isKept) return { ...file, note: 'Too much changed in this file to show here.' }
    return { ...file, before, after, live, document, isLoading: canType && !live }
  }, [path, from, counts, canEdit, images, isUnchanged, isBinary, message, before, after, isSameButEndings, isKept, live, document, canType, base_commit])

  useEffect(() => onLoaded((old) => new Map(old).set(path, read())), [onLoaded, path, read])
  return null
}
