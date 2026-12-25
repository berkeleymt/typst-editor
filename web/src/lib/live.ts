/**
 * Live editing over the session's websocket; see `collab/wire.rs` for its messages.
 *
 * Typing never waits on the network: edits go into the local Yjs document right
 * away. Until the server says it has stored them they are unsent, and only this
 * browser tab has them. (Re)connecting sends each side what it lacks.
 */
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { Emitter } from './emitter'
import { WORKSPACE_CACHE } from './kept'
import { type LeftoverReason, leftovers } from './leftovers'

const Kind = { Connect: 0, Open: 1, Edit: 2, Cursor: 3, Leave: 4, Stored: 5 } as const
type KindValue = (typeof Kind)[keyof typeof Kind]

/** The shared text inside each document; the server uses the same name. */
const TEXT = 'content'

function message(kind: KindValue, write: (encoder: encoding.Encoder) => void): Uint8Array<ArrayBuffer> {
  const encoder = encoding.createEncoder()
  encoding.writeUint8(encoder, kind)
  write(encoder)
  return encoding.toUint8Array(encoder) as Uint8Array<ArrayBuffer>
}

function readId(decoder: decoding.Decoder): string {
  const hex = [...decoding.readUint8Array(decoder, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

function writeId(encoder: encoding.Encoder, id: string) {
  const bytes = id.replaceAll('-', '').match(/../g) ?? []
  encoding.writeUint8Array(
    encoder,
    Uint8Array.from(bytes, (byte) => parseInt(byte, 16)),
  )
}

export type Connection =
  | 'connecting'
  | 'connected'
  | 'offline'
  /** Nobody is signed in here any more; it connects once someone is. */
  | 'signed-out'
  /** This person can't edit here any more; nothing more can be sent. */
  | 'ended'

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
      /** For `undone`: it clashed with later edits, so the file has a conflict now. */
      conflict?: boolean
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
/** How long a request about a session waits for what was typed in it to arrive. */
const ARRIVAL_MS = 10_000
/** Leaving the page asks first if the server has been silent about an edit for this long. */
const SLOW_MS = 1_000
/** How much a browser still sends after the page is gone: 64 KiB, addresses included. */
const MOST_AFTER_LEAVING = 60_000

/** Where this device keeps which folders are open in a workspace's file tree. */
export const foldersKey = (workspace: string) => `typst-editor:folders:${workspace}`

/** Heard by every tab, the signing-out one included. */
export const SIGNED_OUT = 'typst-editor:signed-out'

/** What this device keeps of a workspace, by the start of its localStorage key. */
const KEPT_HERE = ['main', 'folders'].map((kind) => `typst-editor:${kind}:`)

/** Removes what this device keeps of workspaces, for the next person who uses it. */
export async function forgetDocuments() {
  for (const key of Object.keys(localStorage)) {
    if (KEPT_HERE.some((start) => key.startsWith(start))) localStorage.removeItem(key)
  }
  await globalThis.caches?.delete(WORKSPACE_CACHE).catch(() => false)
}

/** A document of the server that is open in this browser tab. */
type Document = {
  /** Always the same Yjs history. */
  id: string
  /** Where the file is now. */
  path: string
  doc: Y.Doc
  awareness: Awareness
  /** How many edits were made here. */
  made: number
  /** How many of them the server said it stored. The others are unsent, and only in `doc`. */
  stored: number
  /** What `doc` had before the first unsent one. */
  sent: Uint8Array
}

const unsentIn = ({ made, stored }: Document) => made - stored

const textOf = ({ doc }: Document) => doc.getText(TEXT)

type FileStatus =
  | { state: 'loading' }
  | { state: 'ready'; document: Document }
  /** Deleted, or not a text file. */
  | { state: 'gone' }
  /** Renamed; `to` is its new path. */
  | { state: 'moved'; to: string }

/** A file that is shown somewhere, by its path. */
export class LiveFile extends Emitter {
  private status: FileStatus = { state: 'loading' }
  /** How many places show it. */
  users = 0
  readonly path: string

  constructor(path: string) {
    super()
    this.path = path
  }

  get state() {
    return this.status.state
  }

  /** The file's new path, once it was renamed. */
  get movedTo(): string | null {
    return this.status.state === 'moved' ? this.status.to : null
  }

  get document(): Document | null {
    return this.status.state === 'ready' ? this.status.document : null
  }

  get awareness(): Awareness | null {
    return this.document?.awareness ?? null
  }

  get text(): Y.Text | null {
    return this.document && textOf(this.document)
  }

  /** Whoever follows it hears of this once `announce` is called. */
  become(status: FileStatus) {
    this.status = status
  }

  announce() {
    this.emit()
  }
}

/** The sessions this tab is connected to: the one being edited, and those left with unsent edits. */
const lives = new Map<string, SessionSocket>()

/** One person editing one session. */
export class SessionSocket extends Emitter {
  connection: Connection = 'connecting'
  /** Why it ended, once it has. */
  ended: LeftoverReason | null = null
  readonly workspace: string
  readonly sessionId: string
  private readonly person: string
  /** Called when the file tree may have changed. */
  private onTreeChange = () => {}
  /** Where every document of the session was when the server last said, also those that aren't open here. */
  private paths = new Map<string, string>()
  private onRenamed: (now: (path: string) => string) => void = () => {}
  /** Whether the editor shows the session, rather than this only sending what is left. */
  private isShown = false
  private documents = new Map<string, Document>()
  /** The files that are shown somewhere, by path. */
  private files = new Map<string, LiveFile>()
  private ws: WebSocket | null = null
  /** The server has answered `Connect` on this connection, so it gets each edit as it is made. */
  private isSynced = false
  /** When the oldest unsent edit was made, or the server last stored one. */
  private heardOfEdits = 0
  private lastHeard = 0
  private heartbeat: number | undefined
  private retry = 0
  private timer: number | undefined
  private notices: SessionNotice[] = []
  private people: Present[] = []
  private lookingAt: string | null = null

  private constructor(workspace: string, sessionId: string, person: string) {
    super()
    this.workspace = workspace
    this.sessionId = sessionId
    this.person = person
    this.connect()
    window.addEventListener('online', this.reconnectNow)
    window.addEventListener('offline', this.wentOffline)
  }

  /** The session as this tab has it, connecting if it wasn't. */
  static of(workspace: string, sessionId: string, person: string): SessionSocket {
    const before = lives.get(sessionId)
    if (before?.person === person) return before
    before?.end('someone-else')
    const live = new SessionSocket(workspace, sessionId, person)
    lives.set(sessionId, live)
    return live
  }

  /** The editor shows the session. Each `enter` needs one `leave`. `onRenamed` hears of every file, also those that aren't open here. */
  enter(onTreeChange: () => void, onRenamed: (now: (path: string) => string) => void) {
    this.isShown = true
    this.onTreeChange = onTreeChange
    this.onRenamed = onRenamed
  }

  /** The editor is gone. Stays connected until nothing is unsent. */
  leave() {
    this.isShown = false
    this.onTreeChange = () => {}
    this.onRenamed = () => {}
    this.lookAt(null)
    this.files.clear()
    this.letGoOfUnused()
  }

  getConnection = () => this.connection
  /** True while the server hasn't stored everything typed here. */
  getUnsaved = () => this.unsent().length > 0
  get unsaved() {
    return this.getUnsaved()
  }
  /** Everyone in the session, this person included; as last known while offline. */
  getPeople = () => this.people

  private unsent() {
    return [...this.documents.values()].filter((document) => unsentIn(document) > 0)
  }

  isUnsent = (id: string) => this.unsent().some((document) => document.id === id)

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

  /** Where the server has the session. */
  get address() {
    return `/api/w/${this.workspace}/sessions/${this.sessionId}`
  }

  private url(route: 'live' | 'edits') {
    return `${this.address}/${route}?person=${encodeURIComponent(this.person)}`
  }

  private connect() {
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + this.url('live'))
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.onopen = () => {
      this.retry = 0
      this.lastHeard = Date.now()
      window.clearInterval(this.heartbeat)
      this.heartbeat = window.setInterval(() => this.beat(ws), HEARTBEAT_MS)
      this.sayLookingAt()
      this.send(Kind.Connect, (encoder) => {
        for (const { id, doc } of this.documents.values()) {
          writeId(encoder, id)
          encoding.writeVarUint8Array(encoder, Y.encodeStateVector(doc))
        }
      })
    }
    ws.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      this.lastHeard = Date.now()
      if (typeof data !== 'string') return this.receive(decoding.createDecoder(new Uint8Array(data)))
      if (data === 'pong') return
      const message = JSON.parse(data)
      if (message.type === 'files') {
        this.follow(message)
      } else if (message.type === 'tree') {
        this.onTreeChange()
      } else if (message.type === 'people') {
        this.people = message.people
        this.emit()
      } else if (message.type === 'restored' || message.type === 'undone' || message.type === 'discarded' || message.type === 'restored_all') {
        this.notices = [...this.notices, { ...message, at: Date.now() }]
        this.emit()
      }
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      // Back off up to 10 s between attempts.
      this.lost(Math.min(10_000, 500 * 2 ** this.retry++))
      // The socket can't say why it closed.
      void this.checkAccess()
    }
  }

  private receive(decoder: decoding.Decoder) {
    const kind = decoding.readUint8(decoder)
    if (kind === Kind.Connect) return this.connected(decoder)
    if (kind === Kind.Open) return this.opened(decoder)
    const document = this.documents.get(readId(decoder))
    // Let go of meanwhile.
    if (!document) return
    if (kind === Kind.Edit) {
      Y.applyUpdate(document.doc, decoding.readTailAsUint8Array(decoder), this)
    } else if (kind === Kind.Cursor) {
      applyAwarenessUpdate(document.awareness, decoding.readTailAsUint8Array(decoder), this)
    } else if (kind === Kind.Stored) {
      document.stored += decoding.readVarUint(decoder)
      this.heardOfEdits = Date.now()
      this.letGoOfUnused()
    }
  }

  /** The server's answer to `Connect`: which files there are, and what is missing here of those open here. */
  private connected(decoder: decoding.Decoder) {
    this.follow(JSON.parse(decoding.readVarString(decoder)))
    if (this.ended) return
    while (decoding.hasContent(decoder)) {
      const document = this.documents.get(readId(decoder))
      const theirs = decoding.readVarUint8Array(decoder)
      const missing = decoding.readVarUint8Array(decoder)
      if (!document) continue
      Y.applyUpdate(document.doc, missing, this)
      if (unsentIn(document) > 0) this.sendEdit(document, unsentIn(document), Y.encodeStateAsUpdate(document.doc, theirs))
      const { doc, awareness } = document
      if (awareness.getLocalState() !== null) this.sendCursor(document, [doc.clientID])
    }
    this.isSynced = true
    for (const file of this.files.values()) if (!file.document) this.askFor(file)
    this.setConnection('connected')
    // Someone who may only view is connected like everyone else, but nothing they send is stored.
    if (this.getUnsaved()) void this.checkAccess()
    // Anything that changed while we were away.
    this.onTreeChange()
  }

  /** The server's answer to `Open`. */
  private opened(decoder: decoding.Decoder) {
    const path = decoding.readVarString(decoder)
    const file = this.files.get(path)
    if (!decoding.hasContent(decoder)) {
      if (!file || file.document) return
      file.become({ state: 'gone' })
      return file.announce()
    }
    const id = readId(decoder)
    const document = this.documents.get(id) ?? this.add(id, path)
    Y.applyUpdate(document.doc, decoding.readTailAsUint8Array(decoder), this)
    if (file) {
      file.become({ state: 'ready', document })
      file.announce()
    }
    this.letGoOfUnused()
  }

  /**
   * Makes the open files match the server's list of them, by document id and by
   * path. `moved` has the files that were renamed just now, for those whose id
   * isn't known here.
   */
  private follow({ documents, moved }: { documents: Record<string, string>; moved: Record<string, string> }) {
    const renamed = new Map(Object.entries(moved))
    // Also what was renamed while this page was offline.
    for (const [id, path] of this.paths) if (documents[id] !== undefined && documents[id] !== path) renamed.set(path, documents[id])
    this.paths = new Map(Object.entries(documents))
    for (const document of this.documents.values()) {
      if (documents[document.id] === undefined) this.giveUp(document, 'deleted')
      else document.path = documents[document.id]
    }
    if (renamed.size > 0) this.onRenamed((path) => renamed.get(path) ?? path)
    const changed = new Set<LiveFile>()
    const become = (file: LiveFile, status: FileStatus) => {
      file.become(status)
      changed.add(file)
    }
    for (const file of this.files.values()) {
      // One whose document was just given up has kept its path.
      const to = file.document?.path ?? renamed.get(file.path) ?? file.path
      if (to === file.path) continue
      this.files.delete(file.path)
      become(file, { state: 'moved', to })
    }
    const at = new Map([...this.documents.values()].map((document) => [document.path, document]))
    for (const [path, document] of at) {
      const file = this.files.get(path) ?? new LiveFile(path)
      this.files.set(path, file)
      if (file.document !== document) become(file, { state: 'ready', document })
    }
    for (const file of this.files.values()) {
      if (!file.document || at.has(file.path)) continue
      // Another file may have been made there.
      become(file, { state: 'loading' })
      this.askFor(file)
    }
    // Those who follow a renamed file open it at its new path as they hear of this.
    for (const file of changed) file.announce()
    this.letGoOfUnused()
  }

  /** Asks for the file's document. Before the server has answered `Connect` nothing goes out: that answer asks for every file without one. */
  private askFor(file: LiveFile) {
    if (this.isSynced) this.send(Kind.Open, (encoder) => encoding.writeVarString(encoder, file.path))
  }

  private add(id: string, path: string): Document {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    // Until someone types here.
    awareness.setLocalState(null)
    this.paths.set(id, path)
    const document: Document = { id, path, doc, awareness, made: 0, stored: 0, sent: new Uint8Array() }
    doc.on('update', (update: Uint8Array, origin: unknown, _: Y.Doc, transaction: Y.Transaction) => {
      if (origin === this) return
      if (!this.getUnsaved()) this.heardOfEdits = Date.now()
      if (unsentIn(document) === 0) document.sent = Y.encodeStateVector(transaction.beforeState)
      document.made++
      if (this.isSynced) this.sendEdit(document, 1, update)
      this.emit()
    })
    awareness.on('update', ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
      if (origin !== this && this.isSynced) this.sendCursor(document, [...added, ...updated, ...removed])
    })
    this.documents.set(id, document)
    return document
  }

  /**
   * Takes over a document with edits that an earlier version of the app saved
   * on this device, to send them.
   */
  adopt(id: string, path: string, update: Uint8Array) {
    const document = this.documents.get(id) ?? this.add(id, path)
    Y.applyUpdate(document.doc, update)
    // Even if there was nothing new in it, only the server knows whether it has all of it.
    if (unsentIn(document) === 0) document.made++
    document.sent = Y.encodeStateVector(new Y.Doc())
    this.heardOfEdits = Date.now()
    // The server follows the documents named as it connects.
    this.drop(0)
  }

  /** The document can't take edits any more. */
  private giveUp(document: Document, reason: LeftoverReason) {
    if (unsentIn(document) > 0) {
      const { id, path } = document
      leftovers.add({ document: id, workspace: this.workspace, path, text: textOf(document).toString(), reason })
    }
    this.forget(document)
  }

  private forget({ id, doc, awareness }: Document) {
    this.documents.delete(id)
    awareness.destroy()
    doc.destroy()
  }

  /** Lets go of what nothing shows and has nothing unsent, and of the session once that is everything. */
  private letGoOfUnused() {
    for (const file of this.files.values()) {
      if (file.users <= 0 && !(file.document && unsentIn(file.document) > 0)) this.files.delete(file.path)
    }
    for (const document of this.documents.values()) {
      if (unsentIn(document) > 0 || this.files.get(document.path)?.document === document) continue
      this.forget(document)
      this.send(Kind.Leave, (encoder) => writeId(encoder, document.id))
    }
    if (!this.isShown && this.documents.size === 0) this.close()
    this.emit()
  }

  /** Starts following a file. Each `open` needs one `release`. */
  open(path: string): LiveFile {
    let file = this.files.get(path)
    if (!file) {
      file = new LiveFile(path)
      const document = [...this.documents.values()].find((document) => document.path === path)
      this.files.set(path, file)
      if (document) file.become({ state: 'ready', document })
      else this.askFor(file)
    }
    file.users++
    return file
  }

  release(file: LiveFile) {
    file.users--
    if (file.users === 0 && this.files.get(file.path) === file) this.letGoOfUnused()
  }

  /** The browser says the network is gone; a socket can take minutes to notice by itself. */
  private wentOffline = () => this.drop(10_000)

  /** Gives up on the current socket and tries a new one after `retryIn` ms. */
  private drop(retryIn: number) {
    const { ws } = this
    if (!ws) return
    this.lost(retryIn)
    ws.close()
  }

  /** The socket is gone; tries a new one after `retryIn` ms. */
  private lost(retryIn: number) {
    this.disconnect()
    if (this.connection !== 'signed-out') this.setConnection('offline')
    // The browser's `online` event reconnects sooner; this covers it never firing.
    this.timer = window.setTimeout(() => this.connect(), retryIn)
  }

  /** Other people's cursors are stale here now, and this person's are gone there. */
  private disconnect() {
    this.ws = null
    this.isSynced = false
    window.clearInterval(this.heartbeat)
    for (const { doc, awareness } of this.documents.values()) {
      const { meta } = awareness
      const own = doc.clientID
      const others = [...awareness.getStates().keys()].filter((id) => id !== own)
      removeAwarenessStates(awareness, others, this)
      // An announcement counts only with a newer clock than the last one, and on
      // reconnecting the same ones are made again. So forget the others' clocks,
      // and move this one past the removal, for which the server added 1.
      for (const id of others) meta.delete(id)
      const last = meta.get(own)
      if (last) meta.set(own, { ...last, clock: last.clock + 2 })
    }
  }

  /** Sends a heartbeat, or gives up on a socket the server has gone silent on. */
  private beat(ws: WebSocket) {
    if (this.ws !== ws) return window.clearInterval(this.heartbeat)
    if (ws.readyState !== WebSocket.OPEN) return
    if (Date.now() - this.lastHeard > SILENCE_MS) return this.drop(1_000)
    ws.send('ping')
  }

  private reconnectNow = () => {
    if (this.ws || this.ended) return
    window.clearTimeout(this.timer)
    this.connect()
  }

  /** Whether this person is still the one signed in here, and may still edit. Ends the session if not. */
  private async checkAccess() {
    const read = async (url: string) => {
      const response = await fetch(url)
      return { status: response.status, body: response.ok ? await response.json() : null }
    }
    try {
      const [me, workspace] = await Promise.all([read('/api/me'), read(`/api/w/${this.workspace}`)])
      if (this.ended) return
      if (workspace.status === 401) {
        if (!this.ws) this.setConnection('signed-out')
      } else if (me.body && me.body.id !== this.person) this.end('someone-else')
      else if (workspace.status === 403 || workspace.status === 404) this.end('no-access')
      else if (!workspace.body) return
      else if (workspace.body.role === 'view') this.end('read-only')
      else if (!workspace.body.sessions.some(({ id }: { id: string }) => id === this.sessionId)) this.end('discarded')
      else if (!this.ws) this.setConnection('offline')
    } catch {
      // Not reachable: the next attempt to connect asks again.
    }
  }

  /**
   * Settles once the server has everything that was typed here before this; what is typed meanwhile isn't waited for.
   * Fails if that takes too long, or can't happen any more.
   */
  async arrived(): Promise<void> {
    const typed = this.unsent().map((document) => ({ document, made: document.made }))
    const late = () => typed.filter(({ document, made }) => document.stored < made)
    if (typed.length === 0) return
    await new Promise<void>((resolve, reject) => {
      const settle = () => {
        window.clearTimeout(timer)
        stop()
        if (late().length > 0) reject(new Error("What you typed last hasn't reached the server yet."))
        else resolve()
      }
      const timer = window.setTimeout(settle, ARRIVAL_MS)
      const stop = this.subscribe(() => {
        const left = late()
        // One that was given up isn't in `documents` any more.
        if (left.length === 0 || left.some(({ document }) => !this.documents.has(document.id))) settle()
      })
    })
  }

  private send(kind: KindValue, write: (encoder: encoding.Encoder) => void) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(message(kind, write))
  }

  private sendEdit({ id }: Document, count: number, update: Uint8Array) {
    this.send(Kind.Edit, (encoder) => {
      writeId(encoder, id)
      encoding.writeVarUint(encoder, count)
      encoding.writeUint8Array(encoder, update)
    })
  }

  private sendCursor({ id, awareness }: Document, clients: number[]) {
    this.send(Kind.Cursor, (encoder) => {
      writeId(encoder, id)
      encoding.writeUint8Array(encoder, encodeAwarenessUpdate(awareness, clients))
    })
  }

  /** The unsent edits, as the request that sends them without the socket. */
  private unsentEdits(): Uint8Array<ArrayBuffer> {
    const encoder = encoding.createEncoder()
    for (const { id, doc, sent } of this.unsent()) {
      writeId(encoder, id)
      encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(doc, sent))
    }
    return encoding.toUint8Array(encoder) as Uint8Array<ArrayBuffer>
  }

  /** Whether edits could be lost with the page, although `sendLast` tries. */
  mayLose(): boolean {
    if (!this.getUnsaved()) return false
    return !this.isSynced || Date.now() - this.heardOfEdits > SLOW_MS || this.unsentEdits().length > MOST_AFTER_LEAVING
  }

  /**
   * Sends what is unsent as the page goes away. Browsers can drop what the
   * socket is still sending then. They can also drop a request that goes through
   * the service worker, so that gets the edits to send by itself too. What
   * arrives twice changes nothing.
   */
  sendLast() {
    if (!this.getUnsaved()) return
    const [url, body] = [this.url('edits'), this.unsentEdits()]
    navigator.serviceWorker?.controller?.postMessage({ url, edits: body })
    fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {})
  }

  /** Nothing more can be sent: what is unsent is left for the person to copy. */
  end(reason: LeftoverReason) {
    if (this.ended) return
    this.ended = reason
    for (const document of this.documents.values()) this.giveUp(document, reason)
    const files = [...this.files.values()]
    this.close()
    for (const file of files) {
      file.become({ state: 'loading' })
      file.announce()
    }
    this.setConnection('ended')
  }

  /** Stops, and loses what is unsent. */
  close() {
    window.clearTimeout(this.timer)
    window.removeEventListener('online', this.reconnectNow)
    window.removeEventListener('offline', this.wentOffline)
    if (lives.get(this.sessionId) === this) lives.delete(this.sessionId)
    this.ended ??= 'discarded'
    const { ws } = this
    this.disconnect()
    ws?.close()
    this.files.clear()
    for (const document of this.documents.values()) this.forget(document)
  }

  private setConnection(connection: Connection) {
    this.connection = connection
    this.emit()
  }
}

/**
 * Requests don't go through the socket and can overtake what was just typed, so
 * each one waits for this first. Only one about a session has anything to wait for.
 */
export async function typedTextArrived(url: string) {
  for (const live of [...lives.values()]) if (`${url}/`.startsWith(`${live.address}/`)) await live.arrived()
}

/** This person can't edit the session any more, as something else than its connection found out. */
export const endEditing = (sessionId: string, reason: LeftoverReason) => lives.get(sessionId)?.end(reason)

/** Whether text that only this tab has is lost with it. */
export const hasUnsentText = () => leftovers.all.length > 0 || [...lives.values()].some((live) => live.unsaved)

/** Loses that text, once the person said so. */
export function loseUnsentText() {
  for (const live of lives.values()) live.close()
  leftovers.clear()
}

window.addEventListener('beforeunload', (event) => {
  if (leftovers.all.length > 0 || [...lives.values()].some((live) => live.mayLose())) event.preventDefault()
})
window.addEventListener('pagehide', () => lives.forEach((live) => live.sendLast()))
