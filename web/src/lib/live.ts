/**
 * Live editing over the session's websocket. One socket carries every open
 * file; each binary frame is `[kind][path][payload]` (see `collab/wire.rs`).
 *
 * Typing never waits on the network: edits go into the local Yjs document
 * (kept in IndexedDB too) and are sent when the socket is up.
 */
import { fromBase64, toBase64 } from 'lib0/buffer'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { clearDocument, IndexeddbPersistence } from 'y-indexeddb'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { WORKSPACE_CACHE } from './kept'

const Kind = { Open: 0, StateVector: 1, Update: 2, Awareness: 3, Close: 4, Moved: 5 } as const
type KindValue = (typeof Kind)[keyof typeof Kind]

/** The shared text inside each document; the server uses the same name. */
const TEXT = 'content'

function frame(kind: KindValue, path: string, payload?: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeUint8(encoder, kind)
  encoding.writeVarString(encoder, path)
  if (payload) encoding.writeUint8Array(encoder, payload)
  return encoding.toUint8Array(encoder)
}

function uuid(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function uuidBytes(id: string): Uint8Array {
  return Uint8Array.from(id.match(/../g) ?? [], (byte) => parseInt(byte, 16))
}

/** Where this device remembers which document its saved copy of a file belongs to. */
const docKey = (sessionId: string, path: string) => `typst-editor:doc:${sessionId}:${path}`
const storeName = (sessionId: string, docId: string) => `typst-editor:${sessionId}:${docId}`
const unsentKey = (sessionId: string) => `typst-editor:unsent:${sessionId}`
const keptKey = (sessionId: string) => `typst-editor:kept:${sessionId}`

export type Connection =
  | 'connecting'
  | 'connected'
  | 'offline'
  /** Nobody is signed in here any more; it connects once someone is. */
  | 'signed-out'
  /** The session was discarded; nothing more can be sent to it. */
  | 'ended'

type TypedText = {
  workspace: string
  path: string
  /** The whole file as this device last had it, unsent edits included. */
  text: string
  /** When it was set aside or, if it wasn't, read; in milliseconds since the epoch. */
  at: number
}

/**
 * Text typed on this device that could not be sent: its file was deleted, its
 * session discarded, or the person may only view the workspace now. This is
 * kept so they can copy or download what they wrote.
 */
export type KeptText = TypedText & { reason: 'deleted' | 'discarded' | 'read-only' }

/** Something the server announced to everyone in the session. */
export type SessionNotice =
  | {
      /**
       * `restored`: someone replaced a file with an older version.
       * `discarded`: someone dropped the file's uncommitted changes.
       * Either way what was there before is in the commit `saved`.
       */
      type: 'restored' | 'undone' | 'discarded'
      path: string
      /** For `discarded`: the name the file went back to if that undid a rename. */
      from?: string | null
      by: { id: string; name: string }
      /** The commit that has the content from before; null if there was none. */
      saved: string | null
      /** When it arrived here, in milliseconds since the epoch. */
      at: number
    }
  | {
      /** Someone put the whole workspace back to how it was at `commit`. */
      type: 'restored_all'
      commit: string
      by: { id: string; name: string }
      /** Each file that changed, with the commit that has its content from before. */
      files: { path: string; saved: string | null }[]
      at: number
    }

/** Someone in the session. */
export type Present = {
  id: string
  name: string
  avatar_url: string | null
  /** The files they have open: several with several tabs. */
  paths: string[]
}

/** How often to send a heartbeat, and how long the server may stay silent. */
const HEARTBEAT_MS = 5_000
const SILENCE_MS = 15_000
/** How long a request for a file waits for what was typed in it to arrive. */
const ARRIVAL_MS = 10_000

function readList<T>(key: string): T[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(list) ? (list as T[]) : []
  } catch {
    return []
  }
}

function writeList(key: string, list: unknown[]) {
  if (list.length === 0) localStorage.removeItem(key)
  else localStorage.setItem(key, JSON.stringify(list))
}

/**
 * A tab has edits in the document `docId` that may not have reached the server.
 * The document counts, not `path`: two files can swap names. Tabs share
 * the list and the saved copies, so any of them can send what a closed one
 * left. Each edit renews its tab's mark: removing a mark that was read before
 * the saved copy never drops an edit made after it. `doc` is the whole document
 * if the page was left with these edits: the saved copy can lack the last ones.
 */
type Unsent = { workspace: string; docId: string; path: string; tab: string; edit: number; doc?: string }

/** Marks from before they had a `docId` get the one last known at their path. */
const unsentMarks = (sessionId: string): Unsent[] =>
  readList<Omit<Unsent, 'docId'> & { docId?: string }>(unsentKey(sessionId)).flatMap((mark) => {
    const docId = mark.docId ?? localStorage.getItem(docKey(sessionId, mark.path))
    return docId ? [{ ...mark, docId }] : []
  })

/** Reads what this device has of a document: the saved copy, and what `marks` hold of it. */
async function readSaved(sessionId: string, docId: string, marks: Unsent[]): Promise<Y.Doc> {
  const doc = new Y.Doc()
  await new IndexeddbPersistence(storeName(sessionId, docId), doc).whenSynced
  for (const mark of marks) if (mark.docId === docId && mark.doc) Y.applyUpdate(doc, fromBase64(mark.doc))
  return doc
}

const sameMark = (a: Unsent, b: Unsent) => a.docId === b.docId && a.path === b.path && a.tab === b.tab && a.edit === b.edit

/** The texts kept for a session, also once the session itself is gone. */
export function keptTexts(sessionId: string): KeptText[] {
  return readList<KeptText>(keptKey(sessionId))
}

/** Fired here when the kept texts change; other tabs get a `storage` event. */
const KEPT_CHANGED = 'typst-editor:kept-changed'

function writeKept(sessionId: string, texts: KeptText[]) {
  writeList(keptKey(sessionId), texts)
  window.dispatchEvent(new Event(KEPT_CHANGED))
}

export function onKeptChange(listener: () => void) {
  window.addEventListener(KEPT_CHANGED, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(KEPT_CHANGED, listener)
    window.removeEventListener('storage', listener)
  }
}

/** Someone without access may have come by an address in another capitalization, and the server won't say which is right. */
const isSameWorkspace = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()

/** The texts kept from every session of a workspace, newest first. */
export function keptInWorkspace(workspace: string): KeptText[] {
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(keptKey('')))
    .flatMap((key) => readList<KeptText>(key))
    .filter((kept) => isSameWorkspace(kept.workspace, workspace))
    .sort((a, b) => b.at - a.at)
}

/** Forgets a kept text, once the person has it or doesn't want it. */
export function dismissKeptText(dismissed: KeptText) {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(keptKey(''))) continue
    const texts = readList<KeptText>(key)
    const left = texts.filter((kept) => kept.workspace !== dismissed.workspace || kept.path !== dismissed.path || kept.text !== dismissed.text)
    if (left.length < texts.length) writeKept(key.slice(keptKey('').length), left)
  }
}

/** Keeps a text beside earlier ones of the same file, which may have been deleted more than once. */
function keep(sessionId: string, kept: KeptText) {
  const others = keptTexts(sessionId).filter((other) => other.path !== kept.path || other.text !== kept.text)
  writeKept(sessionId, [...others, kept])
}

/** Whether this device has edits of a session that may not have reached the server. */
export const hasUnsentEdits = (sessionId: string) => unsentMarks(sessionId).length > 0

/** Held by every tab that has a session open, so its saved copies aren't deleted while one still types in them. */
function withOpenLock<T>(sessionId: string, mode: LockMode, run: () => Promise<T>): Promise<T> {
  // Browsers have no locks on plain HTTP; tabs don't wait for each other there.
  const locks = navigator.locks as LockManager | undefined
  return locks ? locks.request(`typst-editor:open:${sessionId}`, { mode }, run) : run()
}

/** Removes the saved copy of a document, and its marks. */
async function clearUnsent(sessionId: string, docId: string, path: string) {
  await clearDocument(storeName(sessionId, docId))
  const marks = unsentMarks(sessionId).filter((mark) => mark.docId !== docId)
  if (localStorage.getItem(docKey(sessionId, path)) === docId) localStorage.removeItem(docKey(sessionId, path))
  writeList(unsentKey(sessionId), marks)
}

/**
 * Sets aside every unsent edit of a session that can't take them any more, as
 * soon as no tab has it open, and returns all its kept texts. For a page that
 * finds the session gone (404) without a `SessionSocket`, which does this
 * itself when it finds out, and for one whose person may only view the
 * workspace now.
 */
export function keepUnsentTexts(
  workspace: string,
  sessionId: string,
  reason: KeptText['reason'] = 'discarded',
): Promise<KeptText[]> {
  return withOpenLock(sessionId, 'exclusive', async () => {
    const marks = unsentMarks(sessionId)
    for (const [docId, path] of new Map(marks.map((mark) => [mark.docId, mark.path]))) {
      const doc = await readSaved(sessionId, docId, marks)
      try {
        // A copy with nothing in it, not even deleted text, was already set aside by another tab.
        if (doc.store.clients.size)
          keep(sessionId, { workspace, path, text: doc.getText(TEXT).toString(), reason, at: Date.now() })
      } catch {
        // No room for it: the saved copy and its marks stay.
        doc.destroy()
        continue
      }
      doc.destroy()
      await clearUnsent(sessionId, docId, path)
    }
    return keptTexts(sessionId)
  })
}

/** Where this device keeps which folders are open in a workspace's file tree. */
export const foldersKey = (workspace: string) => `typst-editor:folders:${workspace}`

/** An unsent edit still on this device, ready to be sent if its person gets access again. */
export type UnsentText = TypedText & { reason: 'no-access'; sessionId: string; docId: string }

/**
 * The files of a workspace with unsent edits, for someone who has no access to
 * it now. It only looks: nothing says that the sessions are gone.
 */
export async function unsentInWorkspace(workspace: string): Promise<UnsentText[]> {
  const found: UnsentText[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(unsentKey(''))) continue
    const sessionId = key.slice(unsentKey('').length)
    const marks = unsentMarks(sessionId)
    if (!marks.some((mark) => isSameWorkspace(mark.workspace, workspace))) continue
    for (const [docId, path] of new Map(marks.map((mark) => [mark.docId, mark.path]))) {
      const doc = await readSaved(sessionId, docId, marks)
      if (doc.store.clients.size)
        found.push({ workspace, sessionId, docId, path, text: doc.getText(TEXT).toString(), reason: 'no-access', at: Date.now() })
      doc.destroy()
    }
  }
  return found
}

/** Deletes an unsent edit from this device, once no tab has its session open. */
export function deleteUnsent({ sessionId, docId, path }: UnsentText): Promise<void> {
  return withOpenLock(sessionId, 'exclusive', () => clearUnsent(sessionId, docId, path))
}

/** Heard by every tab, the signing-out one included: a document open in any would otherwise stay. */
export const SIGNED_OUT = 'typst-editor:signed-out'

/** What this device keeps of documents and their names, by the start of its localStorage key. */
const KEPT_HERE = ['doc', 'unsent', 'kept', 'main', 'sending', 'folders'].map((kind) => `typst-editor:${kind}:`)

/** Whether forgetting everything would lose text that exists nowhere else. */
export function hasUnsentText(): boolean {
  return Object.keys(localStorage).some(
    (key) => ['unsent', 'kept', 'sending'].some((kind) => key.startsWith(`typst-editor:${kind}:`)),
  )
}

/**
 * Removes every document from this device, for the next person who uses it.
 * A copy that is still open, here or in another tab, goes once it is closed.
 */
export async function forgetDocuments() {
  for (const key of Object.keys(localStorage)) {
    if (KEPT_HERE.some((start) => key.startsWith(start))) localStorage.removeItem(key)
  }
  for (const { name } of await indexedDB.databases()) {
    if (name?.startsWith('typst-editor:')) indexedDB.deleteDatabase(name)
  }
  await globalThis.caches?.delete(WORKSPACE_CACHE).catch(() => false)
}

/**
 * Marks, for every tab, that this one has sent edits the server hasn't
 * confirmed, so signing out elsewhere asks before deleting them.
 */
const sendingKey = `typst-editor:sending:${crypto.getRandomValues(new Uint32Array(2)).join('-')}`
const sending = new Set<SessionSocket>()

function noteSending(socket: SessionSocket, busy: boolean) {
  if (busy) sending.add(socket)
  else sending.delete(socket)
  if (sending.size > 0) localStorage.setItem(sendingKey, '')
  else localStorage.removeItem(sendingKey)
}

type Listener = () => void

class Emitter {
  private listeners = new Set<Listener>()
  subscribe = (listener: Listener) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  protected emit() {
    this.listeners.forEach((l) => l())
  }
}

/** A document as this device has it. It outlives the `LiveFile` when the file is renamed. */
type Copy = {
  doc: Y.Doc
  awareness: Awareness
  /** Which document on the server `doc` is a copy of. */
  docId: string
  stored: IndexeddbPersistence
}

type FileStatus =
  /** Waiting for the document, or for its text. */
  | { state: 'loading'; copy: Copy | null }
  | { state: 'ready'; copy: Copy }
  /** Deleted, or not a text file. */
  | { state: 'gone' }
  /** Renamed; `to` is its new path. */
  | { state: 'moved'; to: string }

const textOf = (copy: Copy) => copy.doc.getText(TEXT)

function destroy({ doc, awareness, stored }: Copy) {
  void stored.destroy()
  awareness.destroy()
  doc.destroy()
}

export class LiveFile extends Emitter {
  private status: FileStatus = { state: 'loading', copy: null }
  /** The server got everything in the copy on this connection, and gets each edit as it is made. */
  private synced = false
  /** The server said the document was renamed, so this path is free for another. */
  leaving = false
  private readonly cacheKey: string
  private socket: SessionSocket
  readonly path: string

  constructor(socket: SessionSocket, path: string, copy?: Copy) {
    super()
    this.socket = socket
    this.path = path
    this.cacheKey = docKey(socket.sessionId, path)
    if (copy) {
      this.adopt(copy)
      return
    }
    // Opened before on this device: show the saved copy without waiting for the server.
    const known = localStorage.getItem(this.cacheKey)
    if (known) void this.use(known)
  }

  get state() {
    return this.status.state
  }

  /** The file's new path, once it was renamed. */
  get movedTo(): string | null {
    return this.status.state === 'moved' ? this.status.to : null
  }

  private get copy(): Copy | null {
    return 'copy' in this.status ? this.status.copy : null
  }

  get docId(): string | null {
    return this.copy?.docId ?? null
  }

  get awareness(): Awareness | null {
    return this.copy?.awareness ?? null
  }

  get text(): Y.Text | null {
    return this.copy && textOf(this.copy)
  }

  /** Switches to the document `docId`, loading this device's saved copy of it. */
  private async use(docId: string) {
    if (this.docId === docId) return
    this.discard()
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const stored = new IndexeddbPersistence(storeName(this.socket.sessionId, docId), doc)
    const copy = { doc, awareness, docId, stored }
    this.adopt(copy)

    await stored.whenSynced
    if (this.copy !== copy) return
    // A saved copy with content can be edited right away; an empty one waits for the server.
    if (textOf(copy).length > 0) this.become({ state: 'ready', copy })
    this.sync()
  }

  /** Makes this the document shown for the file, and sends what is typed in it from here. */
  private adopt(copy: Copy) {
    localStorage.setItem(this.cacheKey, copy.docId)
    copy.doc.on('update', this.edited)
    copy.awareness.on('update', this.announced)
    this.become({ state: textOf(copy).length > 0 ? 'ready' : 'loading', copy })
  }

  /** Takes over a document that was renamed to this path, which someone here had already opened. */
  join(copy: Copy) {
    if (!this.copy) return this.adopt(copy)
    // Opened from the same saved copy, which may not have had the last edits yet.
    if (this.copy.docId === copy.docId) {
      // Named as coming from elsewhere, so undo here doesn't take back what others typed.
      Y.applyUpdate(this.copy.doc, Y.encodeStateAsUpdate(copy.doc), copy.stored)
    }
    localStorage.setItem(this.cacheKey, copy.docId)
    destroy(copy)
  }

  /** Gives up the document, to go on as the file `to`. */
  private handOver(to: string): Copy | null {
    const { copy } = this
    if (copy) {
      // Whoever follows to the new name announces their cursor again there.
      this.disconnected()
      copy.doc.off('update', this.edited)
      copy.awareness.off('update', this.announced)
    }
    // Not announced yet: those who follow must find the document at its new path.
    this.status = { state: 'moved', to }
    return copy
  }

  private edited = (update: Uint8Array, origin: unknown) => {
    if (!this.copy || origin === this.socket || origin === this.copy.stored) return
    // Until then the server may not be listening; its `StateVector` is answered with these edits too.
    const sent = this.synced && this.socket.send(frame(Kind.Update, this.path, update))
    this.socket.noteLocalEdit(this.copy.docId, this.path, sent)
  }

  private announced = ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    if (origin === this.socket || !this.awareness) return
    const changed = [...added, ...updated, ...removed]
    this.socket.send(frame(Kind.Awareness, this.path, encodeAwarenessUpdate(this.awareness, changed)))
  }

  /** Asks the server for what this copy is missing; it asks back for the reverse. */
  private sync() {
    if (!this.copy) return
    const { doc, awareness } = this.copy
    this.socket.send(frame(Kind.StateVector, this.path, Y.encodeStateVector(doc)))
    if (awareness.getLocalState() !== null) {
      const update = encodeAwarenessUpdate(awareness, [doc.clientID])
      this.socket.send(frame(Kind.Awareness, this.path, update))
    }
  }

  /** The socket (re)connected: follow the document again. */
  connected() {
    if (this.state === 'gone' || this.leaving) return
    // Naming the document lets the server say where it went if it was renamed.
    this.socket.send(frame(Kind.Open, this.path, this.docId ? uuidBytes(this.docId) : undefined))
  }

  /** The socket dropped: other people's cursors are stale here, and this person's are gone there. */
  disconnected() {
    this.synced = false
    if (!this.copy) return
    const { doc, awareness } = this.copy
    const { meta } = awareness
    const own = doc.clientID
    const others = [...awareness.getStates().keys()].filter((id) => id !== own)
    removeAwarenessStates(awareness, others, this.socket)
    // An announcement counts only with a newer clock than the last one, and on
    // reconnecting the same ones are made again. So forget the others' clocks,
    // and move this one past the removal, for which the server added 1.
    for (const id of others) meta.delete(id)
    const last = meta.get(own)
    if (last) meta.set(own, { ...last, clock: last.clock + 2 })
  }

  async receive(kind: number, decoder: decoding.Decoder) {
    const payload = decoding.readTailAsUint8Array(decoder)
    switch (kind) {
      case Kind.Open: {
        const docId = uuid(payload)
        if (docId === this.docId) {
          this.sync()
          break
        }
        // A different document is at this path now: the file was deleted and made again.
        // With none here yet, don't wait: the text comes right after this and needs a document to go in.
        if (this.docId) await this.setAside('deleted')
        await this.use(docId)
        break
      }
      case Kind.Moved: {
        if (this.leaving) break
        const to = new TextDecoder().decode(payload)
        this.leaving = true
        this.emit()
        await this.copy?.stored.whenSynced
        await this.socket.vacated(to, this.docId)
        const copy = this.handOver(to)
        this.socket.noteMoved(this, to, copy)
        this.emit()
        if (copy) this.socket.letGoIfDone(copy.docId)
        break
      }
      case Kind.Update:
        if (!this.copy) break
        Y.applyUpdate(this.copy.doc, payload, this.socket)
        this.become({ state: 'ready', copy: this.copy })
        break
      case Kind.StateVector: {
        // Until the saved copy is in, what was typed offline is missing from `doc`.
        const { copy } = this
        await copy?.stored.whenSynced
        const marks = await this.readOtherTabs()
        if (!copy || this.copy !== copy) break
        // Everything the server lacks, including what was typed offline.
        if (this.socket.send(frame(Kind.Update, this.path, Y.encodeStateAsUpdate(copy.doc, payload)))) {
          this.synced = true
          this.socket.noteResent(copy.docId, marks)
        }
        break
      }
      case Kind.Awareness:
        if (this.awareness) applyAwarenessUpdate(this.awareness, payload, this.socket)
        break
      case Kind.Close:
        await this.setAside('deleted')
        this.discard()
        localStorage.removeItem(this.cacheKey)
        this.become({ state: 'gone' })
        break
    }
  }

  /**
   * Adds what other tabs saved but may not have sent; they may be closed by
   * now. Returns the marks of all edits that `doc` then has.
   */
  private async readOtherTabs(): Promise<Unsent[]> {
    const { copy, socket } = this
    if (!copy) return []
    const marks = socket.unsentIn(copy.docId)
    if (marks.every((mark) => mark.tab === socket.tab)) return marks
    const saved = await readSaved(socket.sessionId, copy.docId, marks)
    if (this.copy === copy) Y.applyUpdate(copy.doc, Y.encodeStateAsUpdate(saved), copy.stored)
    saved.destroy()
    return marks
  }

  /**
   * This copy can no longer be sent. If it holds edits the server never got,
   * keeps its text for the person before the copy is thrown away.
   */
  async setAside(reason: KeptText['reason']) {
    await this.copy?.stored.whenSynced
    await this.readOtherTabs()
    if (this.copy) this.socket.noteUnsendable(this.copy.docId, this.path, textOf(this.copy).toString(), reason)
  }

  /** The whole document, as text to put in localStorage. */
  encoded(): string | undefined {
    return this.copy ? toBase64(Y.encodeStateAsUpdate(this.copy.doc)) : undefined
  }

  /** Stops following the file. */
  close() {
    this.socket.send(frame(Kind.Close, this.path))
    if (!this.copy) return
    destroy(this.copy)
    this.become({ state: 'loading', copy: null })
  }

  private discard() {
    this.synced = false
    if (!this.copy) return
    const { doc, awareness, stored } = this.copy
    // The saved copy belongs to a document that no longer exists.
    void stored.clearData()
    awareness.destroy()
    doc.destroy()
    this.become({ state: 'loading', copy: null })
  }

  private become(next: FileStatus) {
    const { state, copy } = this
    this.status = next
    if (this.state !== state || this.copy !== copy) this.emit()
  }
}

export class SessionSocket extends Emitter {
  connection: Connection = 'connecting'
  /** True from a local edit until the server has autosaved it to git. */
  private edited = false
  /**
   * Documents with edits made while disconnected that the server hasn't received,
   * by this tab or an earlier one. Marked in localStorage, and followed until sent even when no editor shows
   * them: after switching files, or closing the tab and coming back.
   */
  private unsent: Set<string>
  /** Tells this tab's marks in localStorage from other tabs'. */
  readonly tab = Math.random().toString(36).slice(2)
  private edits = 0
  private notices: SessionNotice[] = []
  private people: Present[] = []
  private lookingAt: string | null = null
  /** Documents with edits sent but not yet known to have arrived. */
  private inFlight = new Map<string, string>()
  /** Documents in `unsent` whose edits were sent but aren't yet known to have arrived, with the marks those edits had. */
  private resent = new Map<string, Unsent[]>()
  /** What was in `inFlight` and `resent` when the server was last asked what arrived, until it answers. */
  private asked: { inFlight: Map<string, string>; resent: Map<string, Unsent[]> } | null = null
  private lastHeard = 0
  private heartbeat: number | undefined
  private ws: WebSocket | null = null
  private files = new Map<string, { file: LiveFile; users: number }>()
  private retry = 0
  private timer: number | undefined
  private closed = false
  private releaseLock!: () => void
  readonly workspace: string
  readonly sessionId: string
  /** Called when the file tree may have changed. */
  private onTreeChange: () => void

  constructor(workspace: string, sessionId: string, onTreeChange: () => void) {
    super()
    this.workspace = workspace
    this.sessionId = sessionId
    this.onTreeChange = onTreeChange
    const released = new Promise<void>((resolve) => (this.releaseLock = resolve))
    void withOpenLock(sessionId, 'shared', () => released)
    this.unsent = new Set(unsentMarks(sessionId).map((mark) => mark.docId))
    this.followUnsent()
    this.connect()
    window.addEventListener('online', this.reconnectNow)
    window.addEventListener('offline', this.wentOffline)
    window.addEventListener('pagehide', this.pageLeft)
  }

  getConnection = () => this.connection
  /** True while anything typed here is not yet in the session's git ref. */
  getUnsaved = () => this.edited || this.unsent.size > 0
  get unsaved() {
    return this.getUnsaved()
  }
  /** Everyone in the session, this person included; as last known while offline. */
  getPeople = () => this.people

  /** Tells the others which file this page shows. */
  lookAt(path: string | null) {
    if (this.lookingAt === path) return
    this.lookingAt = path
    this.sayLookingAt()
  }

  private sayLookingAt() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'looking', path: this.lookingAt }))
  }

  /** What the server announced since this page opened, oldest first. */
  getNotices = () => this.notices

  dismissNotice(notice: SessionNotice) {
    this.notices = this.notices.filter((n) => n !== notice)
    this.emit()
  }

  private connect() {
    if (this.connection === 'ended') return
    const url = `${location.origin.replace(/^http/, 'ws')}/api/w/${this.workspace}/sessions/${this.sessionId}/ws`
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.onopen = () => {
      this.retry = 0
      this.lastHeard = Date.now()
      window.clearInterval(this.heartbeat)
      this.heartbeat = window.setInterval(() => this.beat(ws), HEARTBEAT_MS)
      this.sayLookingAt()
      this.setConnection('connected')
      this.files.forEach(({ file }) => file.connected())
      // Anything that changed while we were away.
      this.onTreeChange()
    }
    ws.onmessage = (event) => {
      this.lastHeard = Date.now()
      if (typeof event.data === 'string') {
        if (event.data === 'pong') return
        if (event.data === 'received') {
          const resent = this.asked?.resent
          this.asked = null
          resent?.forEach((marks, docId) => this.noteCaughtUp(docId, marks))
          this.askReceived()
          this.storeSending()
          this.emit()
          return
        }
        const message = JSON.parse(event.data)
        if (message.type === 'tree') {
          this.setUnsaved(false)
          this.onTreeChange()
        } else if (message.type === 'people') {
          this.people = message.people
          this.emit()
        } else if (message.type === 'restored' || message.type === 'undone' || message.type === 'discarded' || message.type === 'restored_all') {
          this.notices = [...this.notices, { ...message, at: Date.now() }]
          this.emit()
        }
        return
      }
      const decoder = decoding.createDecoder(new Uint8Array(event.data))
      const kind = decoding.readUint8(decoder)
      const path = decoding.readVarString(decoder)
      void this.files.get(path)?.file.receive(kind, decoder)
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.lost()
      this.files.forEach(({ file }) => file.disconnected())
      if (this.closed) return
      if (this.connection !== 'signed-out') this.setConnection('offline')
      // Back off up to 10 s between attempts.
      this.timer = window.setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.retry++))
      // The socket can't say why it closed; ask whether the session still exists and who is asking.
      void fetch(`/api/w/${this.workspace}/sessions/${this.sessionId}`).then(
        (response) => {
          if (response.status === 404) void this.ended()
          else if (!this.closed && !this.ws) this.setConnection(response.status === 401 ? 'signed-out' : 'offline')
        },
        () => {},
      )
    }
  }

  /** The browser says the network is gone; a socket can take minutes to notice by itself. */
  private wentOffline = () => this.drop(10_000)

  /**
   * The browser throws away what the socket hasn't sent yet, and saved copies
   * still being written, so the next page has to send it, from the marks. This
   * page only goes on if the person comes back to it.
   */
  private pageLeft = () => {
    this.drop(0)
    const files = [...this.files.values()].map(({ file }) => file)
    // As new marks: another tab may have read the ones before and be sending a saved copy without the last edits.
    const marks = unsentMarks(this.sessionId).map((mark) =>
      mark.tab === this.tab
        ? { ...mark, edit: ++this.edits, doc: files.find((file) => file.docId === mark.docId)?.encoded() }
        : mark,
    )
    try {
      writeList(unsentKey(this.sessionId), marks)
    } catch {
      // No room for them: the marks stay as they were, and the saved copies have all but the last edits.
    }
  }

  /** Gives up on the current socket and tries a new one after `retryIn` ms. */
  private drop(retryIn: number) {
    const ws = this.ws
    if (!ws || this.closed) return
    this.ws = null
    ws.onclose = null
    ws.close()
    this.lost()
    this.files.forEach(({ file }) => file.disconnected())
    this.setConnection('offline')
    // The browser's `online` event reconnects sooner; this covers it never firing.
    this.timer = window.setTimeout(() => this.connect(), retryIn)
  }

  /** Sends a heartbeat, or gives up on a socket the server has gone silent on. */
  private beat(ws: WebSocket) {
    if (this.ws !== ws) return window.clearInterval(this.heartbeat)
    if (ws.readyState !== WebSocket.OPEN) return
    if (Date.now() - this.lastHeard > SILENCE_MS) return this.drop(1_000)
    ws.send('ping')
  }

  /** Asks the server to say when it has handled everything sent so far, unless it is still to answer. */
  private askReceived() {
    if (this.asked || this.inFlight.size + this.resent.size === 0) return
    if (this.ws?.readyState !== WebSocket.OPEN) return
    this.asked = { inFlight: this.inFlight, resent: this.resent }
    this.inFlight = new Map()
    this.resent = new Map()
    this.ws.send('received?')
  }

  /**
   * Settles once the server has everything typed here in the file at `path`.
   * Requests don't go through the socket and can overtake what was just typed,
   * so one that needs the file's current text waits for this first.
   */
  async arrived(path: string): Promise<void> {
    // Also known for a file that is no longer open, whose last edits can still be on their way.
    const docId = localStorage.getItem(docKey(this.sessionId, path))
    if (!docId) return
    const isOnItsWay = () => [this.unsent, this.inFlight, this.asked?.inFlight].some((docIds) => docIds?.has(docId))
    if (!isOnItsWay()) return
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        stop()
        reject(new Error("What you typed last hasn't reached the server yet."))
      }, ARRIVAL_MS)
      const stop = this.subscribe(() => {
        if (isOnItsWay()) return
        window.clearTimeout(timer)
        stop()
        resolve()
      })
    })
  }

  /** The socket is gone: edits that may not have arrived count as unsent. */
  private lost() {
    window.clearInterval(this.heartbeat)
    const maybeLost = new Map([...(this.asked?.inFlight ?? []), ...this.inFlight])
    maybeLost.forEach((path, docId) => this.markUnsent(docId, path))
    this.inFlight.clear()
    this.resent.clear()
    this.asked = null
    this.storeSending()
    if (!this.closed) this.followUnsent()
  }

  /** Follows every document with unsent edits, so that they are sent once connected. */
  private followUnsent() {
    const followed = new Set([...this.files.values()].map(({ file }) => file.docId))
    for (const { docId, path } of unsentMarks(this.sessionId)) {
      if (!this.unsent.has(docId) || followed.has(docId)) continue
      followed.add(docId)
      // Naming the document makes the server say where it is now. Its last known
      // path can be taken by another that got its name; then any free one will do.
      const at = this.files.has(path) ? docId : path
      localStorage.setItem(docKey(this.sessionId, at), docId)
      this.files.set(at, { file: new LiveFile(this, at), users: 0 })
    }
  }

  private storeSending() {
    noteSending(this, this.asked !== null || this.inFlight.size + this.resent.size > 0)
  }

  private reconnectNow = () => {
    if (this.ws || this.closed || this.connection === 'ended') return
    window.clearTimeout(this.timer)
    this.connect()
  }

  /** Sends a frame if connected, and says whether it did. */
  send(data: Uint8Array): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(data as Uint8Array<ArrayBuffer>)
    return true
  }

  /** Something was typed in `docId`, now at `path`; `sent` is false if the server isn't following along. */
  noteLocalEdit(docId: string, path: string, sent: boolean) {
    if (sent) {
      this.inFlight.set(docId, path)
      this.askReceived()
      this.storeSending()
    } else {
      this.markUnsent(docId, path)
    }
    this.setUnsaved(true)
  }

  /** Everything this tab has of `docId` was sent, the edits of `marks` included; it is caught up once the server has it. */
  noteResent(docId: string, marks: Unsent[]) {
    if (!this.unsent.has(docId) && marks.length === 0) return
    this.resent.set(docId, marks)
    this.askReceived()
    this.storeSending()
  }

  /** The server now has everything this tab has of `docId`, the edits of `marks` included. */
  private noteCaughtUp(docId: string, marks: Unsent[]) {
    this.unmark(marks)
    if (!this.unsent.delete(docId)) return
    // The server says when they are in git, right after this if they already are.
    this.edited = true
    this.letGoIfDone(docId)
  }

  /** Stops following `docId` if no editor shows it and nothing is left to send. */
  letGoIfDone(docId: string) {
    for (const [path, { file, users }] of this.files) {
      if (file.docId !== docId || users > 0 || this.unsent.has(docId)) continue
      this.files.delete(path)
      file.close()
    }
    this.emit()
  }

  /**
   * Forgets what was sent of `docId` without an answer yet, and says whether
   * there was any: the server drops an edit that comes after its file was
   * renamed or deleted.
   */
  private forgetSent(docId: string): boolean {
    this.resent.delete(docId)
    this.asked?.resent.delete(docId)
    return [this.inFlight, this.asked?.inFlight].filter((docIds) => docIds?.delete(docId)).length > 0
  }

  /** `docId` can't be sent any more; if it had edits that may not have arrived, `text` is kept for the person. */
  noteUnsendable(docId: string, path: string, text: string, reason: KeptText['reason']) {
    const marks = this.unsentIn(docId)
    const mayBeLost = [this.unsent, this.inFlight, this.asked?.inFlight].some((docIds) => docIds?.has(docId))
    if (!mayBeLost && marks.length === 0) return
    // First, so that if the browser has no room for it, the edits stay marked and their saved copy stays too.
    keep(this.sessionId, { workspace: this.workspace, path: marks[0]?.path ?? path, text, reason, at: Date.now() })
    this.unmark(marks)
    this.unsent.delete(docId)
    this.forgetSent(docId)
    this.letGoIfDone(docId)
  }

  /**
   * Settles once no other document is followed at `path`. After two files
   * swapped names, the server says so for one after the other, and until then
   * what it sends for `path` can be about either.
   */
  async vacated(path: string, docId: string | null) {
    for (;;) {
      const there = this.files.get(path)?.file
      if (!there?.docId || there.docId === docId || there.leaving) return
      await new Promise<void>((resolve) => {
        const stop = there.subscribe(() => {
          stop()
          resolve()
        })
      })
    }
  }

  /** `file` was renamed to `to`; its document and unsent edits go with it. */
  noteMoved(file: LiveFile, to: string, copy: Copy | null) {
    const from = file.path
    if (this.files.get(from)?.file === file) this.files.delete(from)
    if (!copy) return
    const { docId } = copy
    // Unless the file that got this name is already here.
    if (localStorage.getItem(docKey(this.sessionId, from)) === docId) {
      localStorage.removeItem(docKey(this.sessionId, from))
    }
    writeList(
      unsentKey(this.sessionId),
      unsentMarks(this.sessionId).map((mark) => (mark.docId === docId ? { ...mark, path: to } : mark)),
    )
    if (this.forgetSent(docId)) this.markUnsent(docId, to)
    const there = this.files.get(to)?.file
    if (there && there.state !== 'gone' && !there.leaving) {
      there.join(copy)
    } else {
      const file = new LiveFile(this, to, copy)
      this.files.set(to, { file, users: 0 })
      file.connected()
    }
    this.emit()
  }

  /** The session was discarded: keep what was never sent and stop. */
  private async ended() {
    if (this.closed || this.connection === 'ended') return
    window.clearTimeout(this.timer)
    this.setConnection('ended')
    const files = [...this.files.values()]
    this.files.clear()
    for (const { file } of files) file.close()
    this.releaseLock()
    await keepUnsentTexts(this.workspace, this.sessionId)
    this.unsent.clear()
    this.emit()
  }

  /** The marks of edits in `docId` that may not have reached the server, this tab's and others'. */
  unsentIn(docId: string): Unsent[] {
    return unsentMarks(this.sessionId).filter((mark) => mark.docId === docId)
  }

  /** This tab has an edit in `docId`, now at `path`, that may not have reached the server. */
  private markUnsent(docId: string, path: string) {
    this.unsent.add(docId)
    const others = unsentMarks(this.sessionId).filter((mark) => mark.docId !== docId || mark.tab !== this.tab)
    writeList(unsentKey(this.sessionId), [...others, { workspace: this.workspace, docId, path, tab: this.tab, edit: ++this.edits }])
  }

  private unmark(marks: Unsent[]) {
    const left = unsentMarks(this.sessionId).filter((mark) => !marks.some((gone) => sameMark(mark, gone)))
    writeList(unsentKey(this.sessionId), left)
  }

  /** Starts following a file. Each `open` needs one `release`. */
  open(path: string): LiveFile {
    let entry = this.files.get(path)
    if (!entry) {
      entry = { file: new LiveFile(this, path), users: 0 }
      this.files.set(path, entry)
      entry.file.connected()
    }
    entry.users++
    return entry.file
  }

  release(file: LiveFile) {
    const entry = this.files.get(file.path)
    if (!entry || entry.file !== file || --entry.users > 0) return
    // Keep following a file with unsent edits; `noteCaughtUp` lets go of it.
    if (file.docId && this.unsent.has(file.docId)) return
    this.files.delete(file.path)
    file.close()
  }

  close() {
    this.closed = true
    window.clearTimeout(this.timer)
    window.removeEventListener('online', this.reconnectNow)
    window.removeEventListener('offline', this.wentOffline)
    window.removeEventListener('pagehide', this.pageLeft)
    this.files.forEach(({ file }) => file.close())
    this.files.clear()
    const ws = this.ws
    this.ws = null
    // Now rather than once the socket has closed: signing out clears these marks right after.
    this.lost()
    this.releaseLock()
    ws?.close()
  }

  private setConnection(connection: Connection) {
    this.connection = connection
    this.emit()
  }

  private setUnsaved(edited: boolean) {
    if (this.edited === edited) return
    this.edited = edited
    this.emit()
  }
}
