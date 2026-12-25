/**
 * Edits that earlier versions of the app saved in the browser. The first load
 * of this one sends them, or shows what can't be sent, and then deletes them.
 * A tab still open with an earlier version can't connect any more: it goes on
 * saving what is typed in it here, and loading it again sends that.
 * Remove this once nobody can have such a tab or any edits left.
 */
import { fromBase64 } from 'lib0/buffer'
import { clearDocument, IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'

import { type LeftoverReason, leftovers } from './leftovers'
import { SessionSocket } from './live'

/** Edits in a document that may not have been sent. `doc` is all of it, if a page was left with them. */
type Mark = { workspace: string; path: string; docId?: string; doc?: string }
type Kept = { workspace: string; path: string; text: string; reason: LeftoverReason }

const START = 'typst-editor:'
const unsentKey = (session: string) => `${START}unsent:${session}`
const keptKey = (session: string) => `${START}kept:${session}`
const documentKey = (session: string, path: string) => `${START}doc:${session}:${path}`
const storeName = (session: string, docId: string) => `${START}${session}:${docId}`

function readList<T>(key: string): T[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(list) ? (list as T[]) : []
  } catch {
    return []
  }
}

/** Takes out the entries that `isGone` is true of, whatever was done to the list meanwhile. */
function removeFrom<T>(key: string, isGone: (entry: T) => boolean) {
  const left = readList<T>(key).filter((entry) => !isGone(entry))
  if (left.length === 0) localStorage.removeItem(key)
  else localStorage.setItem(key, JSON.stringify(left))
}

/** Runs once no tab with an earlier version has the session open: those still type into their saved copies. */
function withoutOldTabs(session: string, run: () => Promise<void>): Promise<void> {
  // Browsers have no locks on plain HTTP.
  const locks = navigator.locks as LockManager | undefined
  return locks ? locks.request(`${START}open:${session}`, run) : run()
}

/** Settles once `isNeeded` is false. */
function untilDone(live: SessionSocket | null, isNeeded: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const stops: (() => void)[] = []
    const look = () => {
      if (isNeeded()) return
      for (const stop of stops) stop()
      resolve()
    }
    stops.push(leftovers.subscribe(look))
    if (live) stops.push(live.subscribe(look))
    look()
  })
}

const dashed = (docId: string) => docId.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')

/** Sends the edits in one document, and deletes its saved copy once the server has them or the person dismissed them. */
async function adopt(session: string, docId: string, marks: Mark[], person: string) {
  const { workspace, path } = marks[0]
  const doc = new Y.Doc()
  const stored = new IndexeddbPersistence(storeName(session, docId), doc)
  await stored.whenSynced
  await stored.destroy()
  for (const mark of marks) if (mark.doc) Y.applyUpdate(doc, fromBase64(mark.doc))
  const update = Y.encodeStateAsUpdate(doc)
  // A copy with nothing in it, not even deleted text, was already set aside.
  const isEmpty = doc.store.clients.size === 0
  doc.destroy()
  if (!isEmpty) {
    const id = dashed(docId)
    const live = SessionSocket.of(workspace, session, person)
    live.adopt(id, path, update)
    void untilDone(live, () => live.isUnsent(id) || leftovers.isFrom(id)).then(() => forget(session, docId))
  } else await forget(session, docId)
}

async function forget(session: string, docId: string) {
  // The list first: a saved copy that is missing reads as an empty one.
  removeFrom<Mark>(unsentKey(session), (mark) => mark.docId === docId)
  await clearDocument(storeName(session, docId))
}

function show(session: string, { workspace, path, text, reason }: Kept) {
  // Its document wasn't noted.
  const document = `${session}:${path}:${text}`
  leftovers.add({ document, workspace, path, text, reason })
  void untilDone(null, () => leftovers.isFrom(document)).then(() => removeFrom<Kept>(keptKey(session), (kept) => kept.path === path && kept.text === text))
}

async function adoptSession(session: string, person: string) {
  for (const kept of readList<Kept>(keptKey(session))) show(session, kept)
  const marks = new Map<string, Mark[]>()
  for (const mark of readList<Mark>(unsentKey(session))) {
    // The oldest marks go by the document last known at their path.
    const docId = mark.docId ?? localStorage.getItem(documentKey(session, mark.path))
    if (docId) marks.set(docId, [...(marks.get(docId) ?? []), { ...mark, docId }])
  }
  if (marks.size > 0) localStorage.setItem(unsentKey(session), JSON.stringify([...marks.values()].flat()))
  for (const key of Object.keys(localStorage)) if (key.startsWith(documentKey(session, ''))) localStorage.removeItem(key)
  for (const [docId, of] of marks) await adopt(session, docId, of, person)
  // The others are on the server too.
  for (const { name } of await indexedDB.databases()) {
    const docId = name?.startsWith(storeName(session, '')) ? name.slice(storeName(session, '').length) : undefined
    if (docId && !marks.has(docId)) await clearDocument(storeName(session, docId))
  }
}

let isDone = false

export async function adoptOldEdits(person: string) {
  if (isDone) return
  isDone = true
  const sessions = new Set<string>()
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(`${START}sending:`)) localStorage.removeItem(key)
    const session = new RegExp(`^${START}(?:doc|unsent|kept):([0-9a-f-]{36})`).exec(key)?.[1]
    if (session) sessions.add(session)
  }
  await Promise.all([...sessions].map((session) => withoutOldTabs(session, () => adoptSession(session, person))))
}
