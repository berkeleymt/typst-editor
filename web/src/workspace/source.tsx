import * as stylex from '@stylexjs/stylex'
import { useQuery, useSuspenseQuery } from '@tanstack/react-query'
import { type ComponentProps, type Ref, type RefObject, useCallback, useEffect, useEffectEvent, useImperativeHandle, useMemo, useRef, useSyncExternalStore } from 'react'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { baseFileQuery, fileAtQuery, meQuery } from '../lib/api'
import type { User } from '../lib/colleagues'
import { conflictsIn } from '../lib/conflict-markers'
import { currentContentQuery } from '../lib/history'
import { imageOf } from '../lib/images'
import type { LiveFile, SessionSocket } from '../lib/live'
import { useDataUrl } from '../lib/use-data-url'
import type { SavedView } from '../lib/tabs'
import { useResource } from '../lib/use-resource'
import { typstLanguage } from '../lsp/client'
import { relative } from '../lsp/files'
import { CodeEditor, type EditorHandle } from '../ui/code-editor'
import type { Keep } from '../ui/conflicts'
import { Conflicts } from '../ui/diff'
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

type EditorOptions = Omit<ComponentProps<typeof CodeEditor>, 'handle' | 'text' | 'path' | 'awareness' | 'language' | 'compareTo' | 'saved'> & { savedView: SavedView } & { editor: RefObject<EditorHandle | null> }

/** An image as it is at `at`, a `sessionUrl` or a `commitUrl`. */
export function ImageView({ at, path }: { at: string; path: string }) {
  // Until the new one is here, so the image doesn't blink when a session starts.
  const { data: content } = useQuery({ ...currentContentQuery(at, path), placeholderData: (old) => old })
  const src = useDataUrl(useMemo(() => imageOf(content, path), [content, path]))
  return <div {...stylex.props(styles.imagePane)}>{src && <img src={src} alt={path} {...stylex.props(shared.checkered, styles.image)} />}</div>
}

const NotText = ({ path }: { path: string }) => (
  <EmptyState icon={<FileText size={20} />} title="Not a text file">
    {path} can't be shown here.
  </EmptyState>
)

type CommittedProps = EditorOptions & { workspace: string; commit: string; path: string; blob: string }

/** A file as it is at a commit. */
export function CommittedSource({ workspace, commit, path, blob, savedView, editor, ...options }: CommittedProps) {
  const { data: text } = useQuery({
    ...fileAtQuery(workspace, commit, path),
    // When the branch moves, the old text stays until the new one is here.
    placeholderData: (old, query) => (query?.queryKey[3] === path ? old : undefined),
  })
  const shared = useResource(
    () => {
      if (typeof text !== 'string') return null
      const doc = new Y.Doc()
      doc.getText('content').insert(0, text)
      return { doc, awareness: new Awareness(doc), id: { path, blob } }
    },
    // This stops the awareness's timer too.
    (shared) => shared?.doc.destroy(),
    [text],
  )

  if (text === null) return <NotText path={path} />
  return shared && <CodeEditor {...options} saved={{ by: savedView, id: shared.id }} handle={editor} path={path} text={shared.doc.getText('content')} awareness={shared.awareness} />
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
  /** Show the versions in conflict beside each other instead of the text. */
  isSideBySide: boolean
  handle?: Ref<LiveSourceHandle>
  socket: SessionSocket
  path: string
  /** The file on the default branch that this one is marked as different from: the commit, and its path there. */
  base: { commit: string; path: string }
  /** Reports the file's live text while it is open, for the preview. */
  onLiveText: (live: { path: string; text: Y.Text } | null) => void
  /** Someone renamed the file. */
  onMoved: (to: string) => void
}

/** A file of the session, edited together with everyone else who has it open. */
export function LiveSource({ handle, socket, path, base, onLiveText, onMoved, savedView, editor, isSideBySide, ...options }: LiveProps) {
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
    ...baseFileQuery(socket.workspace, socket.sessionId, base.commit, base.path),
    // Until the new one is here, so the marks don't blink.
    placeholderData: (old) => old,
  })
  // tinymist starts when the first Typst file is opened.
  const language = useMemo(
    () => (path.endsWith('.typ') ? typstLanguage(socket.workspace, socket.sessionId, path) : undefined),
    [socket, path],
  )
  const { file, state } = useLiveFile(socket, path, onMoved)
  const connection = useSyncExternalStore(socket.subscribe, socket.getConnection)
  const text = state === 'ready' ? file?.text : null
  const awareness = state === 'ready' ? file?.awareness : null
  const document = state === 'ready' ? file?.document?.id : null

  const user = useUser()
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

  if (state === 'gone') return <NotText path={path} />
  if (state === 'loading' && connection !== 'connected' && connection !== 'connecting') return <EmptyState icon={<FileText size={20} />} title="You're disconnected">{path} opens once you're connected again.</EmptyState>
  return (
    text &&
    awareness &&
    document && (
      <div {...stylex.props(styles.live)}>
        {/* Kept, as picking a side is an edit there, and to come back to it as it was. */}
        <div {...stylex.props(styles.fill, isSideBySide && styles.hidden)}>
          <CodeEditor {...options} saved={{ by: savedView, id: { document } }} handle={editor} path={path} text={text} awareness={awareness} language={language} compareTo={original ?? null} />
        </div>
        {isSideBySide && (
          <div {...stylex.props(styles.fill)}>
            <SideBySide text={text} onKeep={options.readOnly ? undefined : (line, keep) => editor.current?.settle(line, keep)} />
          </div>
        )}
      </div>
    )
  )
}

function SideBySide({ text, onKeep }: { text: Y.Text; onKeep?: (line: number, keep: Keep) => void }) {
  const subscribe = useCallback(
    (changed: () => void) => {
      text.observe(changed)
      return () => text.unobserve(changed)
    },
    [text],
  )
  const now = useSyncExternalStore(subscribe, () => text.toString())
  const isBroken = useMemo(() => /^(<{4,}|>{4,})/m.test(now) && conflictsIn(now.split('\n')).length === 0, [now])
  if (isBroken)
    return (
      <EmptyState icon={<FileText size={20} />} title="The conflict markers are broken">
        Go back to the text to fix them, or mark the conflict as resolved.
      </EmptyState>
    )
  return <Conflicts text={now} onKeep={onKeep} />
}

/** A file of the session, open for as long as the component is there. */
export function useLiveFile(socket: SessionSocket, path: string | null, onMoved: (to: string) => void) {
  const file = useResource(
    () => (path === null ? null : socket.open(path)),
    (file) => file && socket.release(file),
    [socket, path],
  )
  const state = useSyncExternalStore(
    file?.subscribe ?? (() => () => {}),
    () => file?.state ?? 'loading',
  )
  const moved = useEffectEvent((to: string) => onMoved(to))
  useEffect(() => {
    if (state === 'moved' && file?.movedTo) moved(file.movedTo)
  }, [state, file])
  return { file, state }
}

/** Notices that a file is renamed while something else is in the editor's place. */
export function FollowRename({ socket, path, onMoved }: { socket: SessionSocket; path: string; onMoved: (to: string) => void }) {
  useLiveFile(socket, path, onMoved)
  return null
}

/**
 * Starts loading the file someone points at, so it is there when they click.
 * Returns what to call with the path pointed at, or null once it is none.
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
  return (path: string | null) => {
    window.clearTimeout(timer.current)
    if (path === null || isImage(path)) return
    timer.current = window.setTimeout(() => {
      if (!socket) return load(path)
      const previous = letGo.current
      letGo.current = openAhead(socket, path)
      previous?.()
    }, POINTED_AT_MS)
  }
}

/** Long enough that moving across the file list doesn't load everything on the way. */
const POINTED_AT_MS = 50

/** Opens a file until the returned function is called, or it is deleted or renamed. */
function openAhead(socket: SessionSocket, path: string) {
  const file = socket.open(path)
  let isOpen = true
  const letGo = () => {
    if (!isOpen) return
    isOpen = false
    stop()
    socket.release(file)
  }
  const stop = file.subscribe(() => {
    if (file.state === 'gone' || file.state === 'moved') letGo()
  })
  return letGo
}

const keptOpen = new WeakMap<SessionSocket, Map<string, LiveFile>>()

/** Keeps every file you visit open until you leave the session, so that undo still works when you come back to one. */
export function useKeptOpen(socket: SessionSocket | null, path: string | undefined, onMoved: (from: string, to: string) => void) {
  const moved = useEffectEvent(onMoved)
  useEffect(() => {
    if (!socket || !path) return
    const files = keptOpen.get(socket) ?? new Map<string, LiveFile>()
    keptOpen.set(socket, files)
    const keep = (path: string) => {
      const file = socket.open(path)
      if (files.get(path) === file) return socket.release(file)
      files.set(path, file)
      const stop = file.subscribe(() => {
        if (file.state !== 'gone' && file.state !== 'moved') return
        // Another file can be made at this path later, or already have its name.
        stop()
        if (files.get(path) === file) files.delete(path)
        if (file.movedTo) {
          moved(path, file.movedTo)
          keep(file.movedTo)
        }
        socket.release(file)
      })
    }
    keep(path)
  }, [socket, path])
}
