/**
 * tinymist, the Typst language server, running in this worker as WebAssembly.
 * The page talks JSON-RPC to it as it would to any language server; the
 * session's other files are read from our server when tinymist asks for them.
 */
import init, { TinymistLanguageServer } from 'tinymist-web'
import wasmUrl from 'tinymist-web/pkg/tinymist_bg.wasm?url'

import { fetchKept } from '@/lib/kept'
import { quiet } from '@/lib/quiet'
import { encodePath, fileUri, localPackage, type Spec } from '@/typst/files'

import { LanguagePackages } from './packages'

/** Sent once, before any JSON-RPC: where the session's files are. */
export type Setup = { setup: { filesUrl: string } }
/** Files that changed outside the editor; tinymist gets their new content. */
export type Refresh = { refresh: string[]; files: string[] }
/** The text of a file the editor closed, saved or not. */
export type Closed = { closed: { uri: string; text: string } }

const ROOT = '/w/'
type Rpc = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown }

let filesUrl = ''
let workspaceFiles = new Set<string>()
let server: TinymistLanguageServer
/** The files tinymist wants to hear about, by their path from the root. */
const watched = new Set<string>()
/** Files whose text came from an editor that closed. tinymist may use them without asking to watch them. */
const given = new Set<string>()
const pendingEvents: number[] = []
const post = (message: Rpc) => self.postMessage(JSON.stringify(message))

function pump() {
  for (const event of pendingEvents.splice(0)) server.on_event(event)
}

const isError = (value: unknown): value is { code: number; message: string } =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { code?: unknown }).code === 'number' &&
  typeof (value as { message?: unknown }).message === 'string'

/** The path from the root of a file URI from the page. */
const pathOf = (uri: string) => decodeURIComponent(new URL(uri).pathname)

/**
 * The URI to give tinymist for a path. In WebAssembly it doesn't decode the path
 * of a `file:` URI, but it does decode an `untitled:` one, which it puts in a
 * folder of its own: the `..` leads out of that.
 */
const toTinymist = (path: string) => `untitled:..${encodePath(path)}`

/** What tinymist calls a path: in WebAssembly it doesn't encode it first, so a `#` or `%` stays as it is. */
const writtenByTinymist = (path: string) => new URL(`file://${path}`).href

/** The path a URI from tinymist stands for. */
function fromTinymist(uri: string) {
  const path = uri.slice('file://'.length).replace(/(%[\da-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded)
    } catch {
      return encoded
    }
  })
  if (workspaceFiles.has(path.slice(ROOT.length)) && writtenByTinymist(path) === uri) return path
  // A name can itself have something like `%20` in it.
  const literal = [...workspaceFiles].find((file) => file.includes('%') && writtenByTinymist(ROOT + file) === uri)
  return literal === undefined ? path : ROOT + literal
}

function base64(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

async function read(path: string) {
  try {
    let bytes = packages.files.get(path)
    if (!bytes) {
      if (!path.startsWith(ROOT)) throw new Error('outside the workspace')
      const response = await fetch(`${filesUrl}/${encodePath(path.slice(ROOT.length))}`)
      if (!response.ok) throw new Error(`${response.status}`)
      bytes = new Uint8Array(await response.arrayBuffer())
    }
    return { type: 'ok', content: base64(bytes) }
  } catch (error) {
    return { type: 'err', error: String(error) }
  }
}

/** Files tinymist asked for that are still being read. */
const reading = new Set<Promise<void>>()
/** How many times tinymist has asked for files. */
let asked = 0

async function sendFiles(paths: string[], isSync: boolean, texts = new Map<string, string>()) {
  if (paths.length === 0) return
  const inserts = await Promise.all(
    paths.map(async (path) => {
      const text = texts.get(path)
      const content = text === undefined ? await read(path) : { type: 'ok', content: base64(new TextEncoder().encode(text)) }
      return { uri: toTinymist(path), content }
    }),
  )
  await server.on_request('tinymist/fsChange', { inserts, removes: [], isSync })
  pump()
}

const packages = new LanguagePackages((paths) =>
  sendFiles(paths.filter((path) => /\.(typ|toml)$/.test(path)), false),
)

function resolvePackage(spec: Spec): string | undefined {
  if (spec.namespace === 'local') return `${ROOT}${localPackage(spec, (path) => workspaceFiles.has(path))}`
  return spec.namespace === 'preview' ? packages.resolve(spec) : undefined
}

/** What the answer to these depends on may be in a package that is still downloading. */
const NEEDS_PACKAGES = new Set(['textDocument/completion', 'textDocument/definition', 'textDocument/hover', 'textDocument/signatureHelp'])

/** The editor only knows plain locations, not links. */
function toLocations(result: unknown) {
  if (!Array.isArray(result)) return result
  return result.map((link) => {
    const { uri, range } = 'targetUri' in link ? { uri: link.targetUri, range: link.targetSelectionRange } : link
    return { uri: fileUri(fromTinymist(uri)), range }
  })
}

/** Requests tinymist makes of its client. */
function fromServer({ id, method, params }: { id: number; method: string; params: any }) {
  let result: unknown = null
  if (method === 'tinymist/fs/watch') {
    for (const uri of params.removes as string[]) watched.delete(fromTinymist(uri))
    const added = (params.inserts as string[]).map(fromTinymist).filter((path) => !watched.has(path))
    for (const path of added) watched.add(path)
    if (added.length > 0) {
      asked++
      const read = sendFiles(added, true).finally(() => reading.delete(read))
      reading.add(read)
    }
  } else if (method === 'workspace/configuration') {
    result = (params.items as unknown[]).map(() => null)
  }
  // Answered after tinymist returns to us; it can't take a reply while it is still asking.
  queueMicrotask(() => {
    server.on_response({ id, result })
    pump()
  })
}

/** The same message, with the file it is about named so that tinymist finds it. */
function forTinymist(message: Rpc): Rpc {
  const params = message.params as { textDocument?: { uri: string } } | undefined
  if (!params?.textDocument) return message
  const { textDocument } = params
  return { ...message, params: { ...params, textDocument: { ...textDocument, uri: toTinymist(pathOf(textDocument.uri)) } } }
}

async function fromPage(message: Rpc) {
  if (message.method === undefined) return // a reply to a request we never forward
  if (message.id === undefined) {
    server.on_notification(message.method, message.params ?? {})
    pump()
    return
  }
  const ask = async (params = message.params ?? {}) => {
    let result: unknown
    try {
      result = await server.on_request(message.method!, params)
    } catch (error) {
      result = { code: -32603, message: String(error) }
    }
    pump()
    return result
  }
  const waits = NEEDS_PACKAGES.has(message.method)
  if (waits) await packages.settled()
  let before = asked
  let result = await ask()
  // Answering may have needed files tinymist had not read yet, like imports
  // and their imports, or packages that started to download.
  for (let tries = 0; waits && tries < 8; tries++) {
    const downloaded = await packages.settled()
    if (!downloaded && asked === before && reading.size === 0) break
    await Promise.all(reading)
    before = asked
    result = await ask()
  }
  if (message.method === 'textDocument/definition') {
    // tinymist finds nothing with the cursor right after a name at the end of a line.
    const { position, ...rest } = message.params as { position: { line: number; character: number } }
    if (result == null && position.character > 0) {
      result = await ask({ ...rest, position: { ...position, character: position.character - 1 } })
    }
    result = toLocations(result)
  }
  post(isError(result) ? { jsonrpc: '2.0', id: message.id, error: result } : { jsonrpc: '2.0', id: message.id, result })
}

// Messages are handled one at a time, in order, once the server is up.
let queue: Promise<unknown> = Promise.resolve()
self.onmessage = (event: MessageEvent<string | Setup | Refresh | Closed>) => {
  const data = event.data
  queue = queue
    .then(async () => {
      if (typeof data === 'string') return fromPage(forTinymist(JSON.parse(data)))
      if ('closed' in data) {
        const path = pathOf(data.closed.uri)
        given.add(path)
        return sendFiles([path], false, new Map([[path, data.closed.text]]))
      }
      if ('refresh' in data) {
        workspaceFiles = new Set(data.files)
        const changed = new Set(data.refresh)
        return sendFiles([...new Set([...watched, ...given])].filter((path) => path.startsWith(ROOT) && changed.has(path.slice(ROOT.length))), false)
      }
      filesUrl = data.setup.filesUrl
      await quiet()
      await init({ module_or_path: fetchKept(wasmUrl) })
      await quiet()
      server = new TinymistLanguageServer({
        sendEvent: (event: number) => {
          pendingEvents.push(event)
          queueMicrotask(pump)
        },
        sendRequest: fromServer,
        sendNotification: ({ method, params }: { method: string; params: unknown }) => {
          // Its log is noisy and its diagnostics duplicate the preview's.
          if (method !== 'tmLog') post({ jsonrpc: '2.0', method, params })
        },
        resolveFn: resolvePackage,
      })
    })
    .catch((error) => console.error('tinymist', error))
}
