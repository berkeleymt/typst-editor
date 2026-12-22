/**
 * Live editing over the session's websocket. One socket carries every open
 * file; each binary frame is `[kind][path][payload]` (see `collab/wire.rs`).
 *
 * Typing never waits on the network: edits go into the local Yjs document
 * (kept in IndexedDB too) and are sent when the socket is up.
 */
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { IndexeddbPersistence } from 'y-indexeddb'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import * as Y from 'yjs'

const Kind = { Open: 0, StateVector: 1, Update: 2, Awareness: 3, Close: 4 } as const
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

export type Connection = 'connecting' | 'connected' | 'offline'
export type FileState =
  /** Waiting for the document. */
  | 'loading'
  | 'ready'
  /** Deleted, moved, or not a text file. */
  | 'gone'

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

export class LiveFile extends Emitter {
  state: FileState = 'loading'
  doc: Y.Doc | null = null
  awareness: Awareness | null = null
  /** Which document on the server `doc` is a copy of. */
  private docId: string | null = null
  private stored: IndexeddbPersistence | null = null
  private readonly cacheKey: string
  private socket: SessionSocket
  readonly path: string

  constructor(socket: SessionSocket, path: string) {
    super()
    this.socket = socket
    this.path = path
    this.cacheKey = `typst-editor:doc:${socket.sessionId}:${path}`
    // Opened before on this device: show the saved copy without waiting for the server.
    const known = localStorage.getItem(this.cacheKey)
    if (known) void this.use(known)
  }

  get text(): Y.Text | null {
    return this.doc?.getText(TEXT) ?? null
  }

  getState = () => this.state

  /** Switches to the document `docId`, loading this device's saved copy of it. */
  private async use(docId: string) {
    if (this.docId === docId) return
    this.discard()
    this.docId = docId
    localStorage.setItem(this.cacheKey, docId)

    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const stored = new IndexeddbPersistence(`typst-editor:${this.socket.sessionId}:${docId}`, doc)
    this.doc = doc
    this.awareness = awareness
    this.stored = stored

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === this.socket || origin === stored) return
      this.socket.noteLocalEdit(this.path, this.socket.send(frame(Kind.Update, this.path, update)))
    })
    awareness.on('update', ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
      if (origin === this.socket) return
      const changed = [...added, ...updated, ...removed]
      this.socket.send(frame(Kind.Awareness, this.path, encodeAwarenessUpdate(awareness, changed)))
    })

    await stored.whenSynced
    if (this.doc !== doc) return
    // A saved copy with content can be edited right away; an empty one waits for the server.
    if (doc.getText(TEXT).length > 0) this.setState('ready')
    this.sync()
  }

  /** Asks the server for what this copy is missing; it asks back for the reverse. */
  private sync() {
    if (!this.doc || !this.awareness) return
    this.socket.send(frame(Kind.StateVector, this.path, Y.encodeStateVector(this.doc)))
    if (this.awareness.getLocalState() !== null) {
      const update = encodeAwarenessUpdate(this.awareness, [this.doc.clientID])
      this.socket.send(frame(Kind.Awareness, this.path, update))
    }
  }

  /** The socket (re)connected: follow the document again. */
  connected() {
    if (this.state !== 'gone') this.socket.send(frame(Kind.Open, this.path))
  }

  /** The socket dropped: other people's cursors are stale. */
  disconnected() {
    if (!this.awareness || !this.doc) return
    const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc!.clientID)
    removeAwarenessStates(this.awareness, others, this.socket)
  }

  async receive(kind: number, decoder: decoding.Decoder) {
    const payload = decoding.readTailAsUint8Array(decoder)
    switch (kind) {
      case Kind.Open: {
        const docId = uuid(payload)
        if (docId === this.docId) this.sync()
        else await this.use(docId)
        break
      }
      case Kind.Update:
        if (!this.doc) break
        Y.applyUpdate(this.doc, payload, this.socket)
        this.setState('ready')
        break
      case Kind.StateVector:
        if (!this.doc) break
        // Everything the server lacks, including what was typed offline.
        if (this.socket.send(frame(Kind.Update, this.path, Y.encodeStateAsUpdate(this.doc, payload)))) {
          this.socket.noteCaughtUp(this.path)
        }
        break
      case Kind.Awareness:
        if (this.awareness) applyAwarenessUpdate(this.awareness, payload, this.socket)
        break
      case Kind.Close:
        this.discard()
        localStorage.removeItem(this.cacheKey)
        this.setState('gone')
        this.socket.noteCaughtUp(this.path)
        break
    }
  }

  /** Stops following the file. */
  close() {
    this.socket.send(frame(Kind.Close, this.path))
    void this.stored?.destroy()
    this.stored = null
    this.awareness?.destroy()
    this.doc?.destroy()
  }

  private discard() {
    // The saved copy belongs to a document that no longer exists.
    void this.stored?.clearData()
    this.awareness?.destroy()
    this.doc?.destroy()
    this.doc = this.awareness = this.stored = this.docId = null
    if (this.state === 'ready') this.setState('loading')
  }

  private setState(state: FileState) {
    if (this.state === state) return
    this.state = state
    this.emit()
  }
}

export class SessionSocket extends Emitter {
  connection: Connection = 'connecting'
  /** True from a local edit until the server has autosaved it to git. */
  private edited = false
  /**
   * Files with edits made while disconnected that the server hasn't received.
   * Kept in localStorage, and followed until sent even when no editor shows
   * them: after switching files, or closing the tab and coming back.
   */
  private unsent: Set<string>
  private readonly unsentKey: string
  private ws: WebSocket | null = null
  private files = new Map<string, { file: LiveFile; users: number }>()
  private retry = 0
  private timer: number | undefined
  private closed = false
  readonly workspace: string
  readonly sessionId: string
  /** Called when the file tree may have changed. */
  private onTreeChange: () => void

  constructor(workspace: string, sessionId: string, onTreeChange: () => void) {
    super()
    this.workspace = workspace
    this.sessionId = sessionId
    this.onTreeChange = onTreeChange
    this.unsentKey = `typst-editor:unsent:${sessionId}`
    this.unsent = new Set(readList(this.unsentKey))
    for (const path of this.unsent) this.files.set(path, { file: new LiveFile(this, path), users: 0 })
    this.connect()
    window.addEventListener('online', this.reconnectNow)
    window.addEventListener('offline', this.wentOffline)
  }

  getConnection = () => this.connection
  /** True while anything typed here is not yet in the session's git ref. */
  getUnsaved = () => this.edited || this.unsent.size > 0
  get unsaved() {
    return this.getUnsaved()
  }

  private connect() {
    const url = `${location.origin.replace(/^http/, 'ws')}/api/w/${this.workspace}/sessions/${this.sessionId}/ws`
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.onopen = () => {
      this.retry = 0
      this.setConnection('connected')
      this.files.forEach(({ file }) => file.connected())
      // Anything that changed while we were away.
      this.onTreeChange()
    }
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        if (JSON.parse(event.data).type === 'tree') {
          this.setUnsaved(false)
          this.onTreeChange()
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
      this.files.forEach(({ file }) => file.disconnected())
      if (this.closed) return
      this.setConnection('offline')
      // Back off up to 10 s between attempts.
      this.timer = window.setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.retry++))
    }
  }

  /** The browser says the network is gone; a socket can take minutes to notice by itself. */
  private wentOffline = () => {
    const ws = this.ws
    if (!ws || this.closed) return
    this.ws = null
    ws.onclose = null
    ws.close()
    this.files.forEach(({ file }) => file.disconnected())
    this.setConnection('offline')
    // The browser's `online` event reconnects; this covers it never firing.
    this.timer = window.setTimeout(() => this.connect(), 10_000)
  }

  private reconnectNow = () => {
    if (this.ws || this.closed) return
    window.clearTimeout(this.timer)
    this.connect()
  }

  /** Sends a frame if connected, and says whether it did. */
  send(data: Uint8Array): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(data as Uint8Array<ArrayBuffer>)
    return true
  }

  /** Something was typed in `path`; `sent` is false if there was no connection to send it on. */
  noteLocalEdit(path: string, sent: boolean) {
    if (!sent && !this.unsent.has(path)) {
      this.unsent.add(path)
      this.storeUnsent()
    }
    this.setUnsaved(true)
  }

  /** The server now has everything this device has of `path` (or the file is gone). */
  noteCaughtUp(path: string) {
    if (!this.unsent.delete(path)) return
    this.storeUnsent()
    const entry = this.files.get(path)
    if (entry && entry.users === 0) {
      this.files.delete(path)
      entry.file.close()
    }
    this.emit()
  }

  private storeUnsent() {
    if (this.unsent.size === 0) localStorage.removeItem(this.unsentKey)
    else localStorage.setItem(this.unsentKey, JSON.stringify([...this.unsent]))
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
    if (this.unsent.has(file.path)) return
    this.files.delete(file.path)
    file.close()
  }

  close() {
    this.closed = true
    window.clearTimeout(this.timer)
    window.removeEventListener('online', this.reconnectNow)
    window.removeEventListener('offline', this.wentOffline)
    this.files.forEach(({ file }) => file.close())
    this.files.clear()
    this.ws?.close()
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

function readList(key: string): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

const COLORS = ['#e11d48', '#ea580c', '#ca8a04', '#16a34a', '#0891b2', '#2563eb', '#7c3aed', '#c026d3']

/** A stable cursor colour per person. */
export function userColor(id: string) {
  let hash = 0
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return COLORS[hash % COLORS.length]
}
