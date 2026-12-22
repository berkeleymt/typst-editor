/**
 * Completion, hover, signature help and go-to-definition from tinymist, which
 * runs in a worker (see `worker.ts`). One server per session, started the first
 * time a Typst file is opened and kept while the tab stays on that session.
 */
import {
  jumpToDefinitionKeymap,
  LSPClient,
  LSPPlugin,
  serverCompletion,
  signatureHelp,
  type Transport,
  Workspace,
  type WorkspaceFile,
} from '@codemirror/lsp-client'
import { EditorState, type Extension } from '@codemirror/state'
import { type EditorView, keymap } from '@codemirror/view'

import { fileUri } from '@/typst/files'

import { typstCode, typstSyntax } from '../lib/typst-syntax'
import { sanitizedPages } from '../preview/sanitize'
import { previewStarted } from '../preview/starting'
import { completeFiles } from './files'
import { hoverDocs } from './hover'
import type { Refresh, Setup } from './worker'

const ROOT = 'file:///w/'
/** By then the preview, which mounts after the editor, has said that it is starting. */
const PREVIEW_MOUNT_MS = 500
/** A preview that takes longer than this to start no longer holds up the language server. */
const PREVIEW_START_MS = 10_000

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Documentation is written by whoever wrote the file, so it is cleaned as pages are. */
function safeHTML(html: string) {
  const holder = document.createElement('div')
  holder.append(sanitizedPages(html))
  return holder.innerHTML
}

const uriOf = (path: string) => fileUri(`/w/${path}`)

type SessionFile = { path: string; blob: string }
type Server = {
  key: string
  client: LSPClient
  worker: Worker
  send: (message: Refresh) => void
  /** Blob id of each file in the session. */
  files: Map<string, string>
  /** The file the editor had open at the last update. */
  editing?: string
  /** Opens a file in the editor. */
  open: (path: string) => void
}
let current: Server | null = null

/** The files open in editors. Going to a definition in another one opens it. */
class SessionWorkspace extends Workspace {
  files: (WorkspaceFile & { view: EditorView })[] = []
  private versions = new Map<string, number>()
  private waiting = new Map<string, (view: EditorView) => void>()

  private nextVersion(uri: string) {
    const version = (this.versions.get(uri) ?? -1) + 1
    this.versions.set(uri, version)
    return version
  }

  syncFiles() {
    return this.files.flatMap((file) => {
      const plugin = LSPPlugin.get(file.view)
      if (!plugin || plugin.unsyncedChanges.empty) return []
      const update = { changes: plugin.unsyncedChanges, file, prevDoc: file.doc }
      file.doc = file.view.state.doc
      file.version = this.nextVersion(file.uri)
      plugin.clear()
      return [update]
    })
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    const file = { uri, languageId, version: this.nextVersion(uri), doc: view.state.doc, view, getView: () => view }
    this.files.push(file)
    this.client.didOpen(file)
    this.waiting.get(uri)?.(view)
  }

  closeFile(uri: string, view: EditorView) {
    if (!this.files.some((file) => file.view === view)) return
    this.files = this.files.filter((file) => file.view !== view)
    this.client.didClose(uri)
  }

  async displayFile(uri: string) {
    const file = this.files.find((file) => file.uri === uri)
    if (file) return file.view
    // Definitions inside packages have no file to show.
    if (!uri.startsWith(ROOT) || !current) return null
    const { open } = current
    const view = await new Promise<EditorView | null>((resolve) => {
      this.waiting.set(uri, resolve)
      setTimeout(() => resolve(null), 10_000)
      open(decodeURIComponent(uri.slice(ROOT.length)))
    })
    this.waiting.delete(uri)
    return view
  }
}

function start(key: string, filesUrl: string): Server {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  // Loading both compilers at once slows down the page and the preview, which comes first.
  const turn = after(PREVIEW_MOUNT_MS).then(() => Promise.race([previewStarted(), after(PREVIEW_START_MS)]))
  const send = (message: string | Setup | Refresh) => void turn.then(() => worker.postMessage(message))
  send({ setup: { filesUrl } })
  const handlers = new Map<(value: string) => void, (event: MessageEvent<string>) => void>()
  const transport: Transport = {
    send,
    subscribe(handler) {
      const listener = (event: MessageEvent<string>) => handler(event.data)
      handlers.set(handler, listener)
      worker.addEventListener('message', listener)
    },
    unsubscribe(handler) {
      const listener = handlers.get(handler)
      if (listener) worker.removeEventListener('message', listener)
      handlers.delete(handler)
    },
  }
  const client = new LSPClient({
    rootUri: ROOT,
    workspace: (client) => new SessionWorkspace(client),
    // Loading the server the first time takes a while, after its wait for the
    // preview; later requests are quick.
    timeout: PREVIEW_START_MS + 60_000,
    initializationOptions: { delegateFsRequests: true },
    extensions: [serverCompletion(), hoverDocs(), signatureHelp(), keymap.of(jumpToDefinitionKeymap)],
    highlightLanguage: (name) => (name === 'typc' ? typstCode : name === 'typ' ? typstSyntax : null),
    sanitizeHTML: safeHTML,
    // Diagnostics come from the preview's compile, which also knows the packages.
    unhandledNotification: () => {},
  }).connect(transport)
  return { key, client, worker, send, files: new Map(), open: () => {} }
}

function serverFor(workspace: string, session: string): Server {
  const key = `${workspace}/${session}`
  if (current?.key !== key) {
    current?.client.disconnect()
    current?.worker.terminate()
    current = start(key, `/api/w/${workspace}/sessions/${session}/files`)
  }
  return current
}

/** The editor extension for one Typst file of a session. */
export function typstLanguage(workspace: string, session: string, path: string): Extension {
  const server = serverFor(workspace, session)
  const files = [{ autocomplete: completeFiles(path, () => [...server.files.keys()]) }]
  return [server.client.plugin(uriOf(path), 'typst'), EditorState.languageData.of(() => files)]
}

/**
 * Keeps the language server up to date with the session: call it whenever the
 * files change. `editing` is the file open in the editor, whose text the
 * server gets from there; `open` shows another one.
 */
export function updateLanguage(
  workspace: string,
  session: string,
  { files, editing, open }: { files: SessionFile[]; editing?: string; open: (path: string) => void },
) {
  if (current?.key !== `${workspace}/${session}`) return
  current.open = open
  const before = current.files
  current.files = new Map(files.map((file) => [file.path, file.blob]))
  const paths = new Set([...before.keys(), ...current.files.keys()])
  const changed = [...paths].filter((path) => before.get(path) !== current?.files.get(path) && path !== editing)
  // While it was open, its saves were left out.
  if (current.editing && current.editing !== editing) changed.push(current.editing)
  current.editing = editing
  if (changed.length > 0) {
    current.send({ refresh: changed, files: [...current.files.keys()] })
  }
}
