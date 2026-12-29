import * as stylex from '@stylexjs/stylex'
import { useQuery, useSuspenseQuery } from '@tanstack/react-query'
import { type ComponentProps, type Ref, type RefObject, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useSyncExternalStore } from 'react'
import type * as Y from 'yjs'

import { meQuery } from '../lib/api'
import type { User } from '../lib/colleagues'
import { committedFileQuery, contentOf, fileQuery, originalOf, sessionFileQuery, utf8Of } from '../lib/contents'
import { type BufferFile, type FrozenText, type LiveText, unixLines } from '../lib/diff-buffer'
import { imageOf } from '../lib/images'
import type { FileRef } from '../lib/file-ids'
import type { LiveFile, SessionSocket } from '../lib/live'
import { useDataUrl } from '../lib/use-data-url'
import type { SavedView } from '../lib/tabs'
import { useResource } from '../lib/use-resource'
import { typstLanguages } from '../lsp/client'
import { relative } from '../lsp/files'
import type { Keep } from '../ui/conflicts'
import { Conflicts } from '../ui/diff'
import { DiffBuffer, type DiffBufferHandle } from '../ui/diff-buffer'
import { EmptyState } from '../ui/feedback'
import { FileText } from '../ui/icons'
import { personColor } from '../ui/person'
import { shared } from '../ui/styles'
import { color } from '../ui/tokens.stylex'

const styles = stylex.create({
  live: { position: 'relative', height: '100%' },
  fill: { position: 'absolute', inset: 0 },
  hidden: { visibility: 'hidden' },
  imagePane: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 24, backgroundColor: color.strip },
  image: { maxWidth: 'min(100%, 480px)', maxHeight: 'min(100%, 480px)', outline: `1px solid ${color.lineStrong}` },
})

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i
export const isImage = (path: string) => IMAGE.test(path)

type EditorOptions = Pick<ComponentProps<typeof DiffBuffer>, 'marks' | 'jumps' | 'vimKeys' | 'relativeNumbers' | 'goTo' | 'onCursor' | 'onVimMode'> & { savedView: SavedView; editor: RefObject<DiffBufferHandle | null> }

/** An image as it is at `at`, a `sessionUrl` or a `commitUrl`. */
export function ImageView({ at, path }: { at: string; path: string }) {
  // Until the new one is here, so the image doesn't blink when a session starts.
  const { data: content } = useQuery({ ...fileQuery(at, 'files', path), select: contentOf, placeholderData: (old) => old })
  const src = useDataUrl(useMemo(() => imageOf(content, path), [content, path]))
  return <div {...stylex.props(styles.imagePane)}>{src && <img src={src} alt={path} {...stylex.props(shared.checkered, styles.image)} />}</div>
}

const NotText = ({ path }: { path: string }) => (
  <EmptyState icon={<FileText size={20} />} title="Not a text file">
    {path} can't be shown here.
  </EmptyState>
)

type CommittedProps = EditorOptions & { workspace: string; commit: string; path: string; blob: string; readOnly: string }

/** A file as it is at a commit. */
export function CommittedSource({ workspace, commit, path, blob, editor, ...options }: CommittedProps) {
  const { data: text, isError } = useQuery({
    ...committedFileQuery(workspace, commit, path),
    select: utf8Of,
    retry: false,
    // When the branch moves, the old text stays until the new one is here.
    placeholderData: (old, query) => (query?.queryKey[3] === path ? old : undefined),
  })
  const files = useMemo(
    (): BufferFile<FrozenText>[] | null => (typeof text === 'string' ? [{ path, kind: 'same', now: { id: { path, blob }, text: unixLines(text), excerpts: 'all' } }] : null),
    [path, blob, text],
  )

  if (text === null || isError) return <NotText path={path} />
  return files && <DiffBuffer {...options} isOneFile autoFocus label={path} handle={editor} files={files} />
}

/** Your name and color, for beside your cursor in other people's editors. */
export function useUser(): User {
  const { data: me } = useSuspenseQuery(meQuery)
  return useMemo(() => {
    const own = personColor(me?.id ?? '')
    return { name: me?.name ?? 'Someone', color: own, colorLight: `color-mix(in oklab, ${own} 25%, transparent)` }
  }, [me])
}

export type LiveSourceHandle = {
  path: string
  /** Writes an `#image(…)` for each path below the cursor's line. */
  insertImages: (paths: string[]) => void
}

type LiveProps = EditorOptions & {
  /** Shows the conflicts in the text beside each other, or that their markers are broken. */
  sideBySide: 'whole' | 'broken' | null
  handle?: Ref<LiveSourceHandle>
  socket: SessionSocket
  /** Its id, and what it is called now. */
  file: string
  path: string
  /** The file on the default branch that this one is marked as different from: the commit, and its path there. */
  base: { commit: string; path: string }
  /** Reports the file's live text while it is open, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
  /** This person changed something. */
  onEdit: () => void
  /** Reports whether a change in the file is open. */
  onChangeOpen: (isOpen: boolean) => void
}

/** A file of the session, edited together with everyone else who has it open. */
export function LiveSource({ handle, socket, file, path, base, onLiveText, onEdit, onChangeOpen, editor, sideBySide, ...options }: LiveProps) {
  useImperativeHandle(
    handle,
    () => ({
      path,
      insertImages: (images) => {
        const folder = path.split('/').slice(0, -1)
        const calls = images.map((image) => `#image("${relative(folder, image).replace(/[\\"]/g, '\\$&')}")`)
        editor.current?.insertLine(calls.join('\n'))
      },
    }),
    [path, editor],
  )
  const { data: original } = useQuery({
    ...sessionFileQuery(socket.workspace, socket.sessionId, 'base', base.path, base.commit),
    select: originalOf,
    // Until the new one is here, so the marks don't blink.
    placeholderData: (old) => old,
  })
  // tinymist starts when the first Typst file is opened.
  const language = useMemo(() => (path.endsWith('.typ') ? typstLanguages(socket.workspace, socket.sessionId) : []), [socket, path])
  const { live, state } = useLiveFile(socket, { id: file, path })
  const connection = useSyncExternalStore(socket.subscribe, socket.getConnection)

  const before = useMemo((): FrozenText | null => (typeof original === 'string' ? { id: { path: base.path, commit: base.commit }, text: unixLines(original) } : null), [original, base.path, base.commit])
  const user = useUser()
  const files = useMemo(
    (): BufferFile[] | null => (live ? [{ path, canEdit: true, now: { ...live, excerpts: 'all' }, ...(before ? { kind: 'changed', before } : { kind: 'same' }) }] : null),
    [path, live, before],
  )

  useEffect(() => {
    if (!live) return
    onLiveText({ path, text: live.text })
    return () => onLiveText(null)
  }, [onLiveText, path, live])

  useEffect(() => () => onChangeOpen(false), [onChangeOpen])

  if (state === 'gone') return <NotText path={path} />
  if (state === 'loading' && connection === 'updated') return <EmptyState icon={<FileText size={20} />} title="The editor was updated">Reload to open {path}.</EmptyState>
  if (state === 'loading' && connection !== 'connected' && connection !== 'connecting') return <EmptyState icon={<FileText size={20} />} title="You're disconnected">{path} opens once you're connected again.</EmptyState>
  return (
    files &&
    live && (
      <div {...stylex.props(styles.live)}>
        {/* Kept, as picking a side is an edit there, and to come back to it as it was. */}
        <div {...stylex.props(styles.fill, sideBySide && styles.hidden)}>
          <DiffBuffer key={live.id.document} {...options} isOneFile autoFocus label={path} handle={editor} files={files} user={user} language={language} onEdit={onEdit} onChangeOpen={onChangeOpen} />
        </div>
        {sideBySide && (
          <div {...stylex.props(styles.fill)}>
            <SideBySide text={live.text} isBroken={sideBySide === 'broken'} onKeep={(line, keep) => editor.current?.settle(line, keep)} />
          </div>
        )}
      </div>
    )
  )
}

function SideBySide({ text, isBroken, onKeep }: { text: Y.Text; isBroken: boolean; onKeep: (line: number, keep: Keep) => void }) {
  const subscribe = useCallback(
    (changed: () => void) => {
      text.observe(changed)
      return () => text.unobserve(changed)
    },
    [text],
  )
  const now = useSyncExternalStore(subscribe, () => text.toString())
  if (isBroken)
    return (
      <EmptyState icon={<FileText size={20} />} title="The conflict markers are broken">
        Go back to the text to fix them, or mark the conflict as resolved.
      </EmptyState>
    )
  return <Conflicts text={now} onKeep={onKeep} />
}

const never = () => () => {}

/** A file of the session, open for as long as the component is there. */
export function useLiveFile(socket: SessionSocket, { id, path }: FileRef) {
  const file = useResource(
    () => (id ? socket.open(id, path) : null),
    (file) => file && socket.release(file),
    [socket, id, path],
  )
  const state = useSyncExternalStore(
    file?.subscribe ?? never,
    () => file?.state ?? 'loading',
  )
  const text = file?.text ?? null
  const awareness = file?.awareness ?? null
  const document = file?.document?.id ?? null
  const live = useMemo<LiveText | null>(() => (text && awareness && document ? { id: { document }, text, awareness } : null), [text, awareness, document])
  return { file, state, live }
}

/**
 * Starts loading the file someone points at, so it is there when they click.
 * Returns what to call with the file pointed at, or null once it is none.
 */
export function useLoadAhead(socket: SessionSocket | null, load: (path: string) => void) {
  const timer = useRef<number | undefined>(undefined)
  const letGo = useRef<(() => void) | null>(null)
  useEffect(
    () => () => {
      window.clearTimeout(timer.current)
      letGo.current?.()
      letGo.current = null
    },
    [socket],
  )
  return (file: FileRef | null) => {
    window.clearTimeout(timer.current)
    if (!file || isImage(file.path)) return
    timer.current = window.setTimeout(() => {
      if (!socket) return load(file.path)
      if (!file.id) return
      const previous = letGo.current
      letGo.current = openAhead(socket, file.id, file.path)
      previous?.()
    }, POINTED_AT_MS)
  }
}

/** Long enough that moving across the file list doesn't load everything on the way. */
const POINTED_AT_MS = 50

/** Opens a file until the returned function is called, or it is deleted. */
function openAhead(socket: SessionSocket, id: string, path: string) {
  const file = socket.open(id, path)
  let isOpen = true
  const letGo = () => {
    if (!isOpen) return
    isOpen = false
    stop()
    socket.release(file)
  }
  const stop = file.subscribe(() => {
    if (file.state === 'gone') letGo()
  })
  return letGo
}

const keptOpen = new WeakMap<SessionSocket, Map<string, LiveFile>>()

/** Keeps every file you visit open until you leave the session, so that undo still works when you come back to one. */
export function useKeptOpen(socket: SessionSocket | null, id: string | undefined, path: string | undefined) {
  useEffect(() => {
    if (!socket || !id || !path) return
    const files = keptOpen.get(socket) ?? new Map<string, LiveFile>()
    keptOpen.set(socket, files)
    const file = socket.open(id, path)
    if (files.get(id) === file) return socket.release(file)
    files.set(id, file)
    const stop = file.subscribe(() => {
      if (file.state !== 'gone') return
      stop()
      if (files.get(id) === file) files.delete(id)
      socket.release(file)
    })
  }, [socket, id, path])
}
