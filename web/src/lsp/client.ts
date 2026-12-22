/**
 * Completion, hover, signature help and go-to-definition from tinymist, which
 * runs in a worker (see `worker.ts`). One server per session, started the first
 * time a Typst file is opened and kept while the tab stays on that session.
 */
import {
  hoverTooltips,
  jumpToDefinitionKeymap,
  LSPClient,
  serverCompletion,
  signatureHelp,
  type Transport,
} from '@codemirror/lsp-client'
import { EditorState, type Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'

import { fileUri } from '@/typst/files'

import { previewStarted } from '../preview/starting'
import { completeFiles } from './files'
import type { Refresh, Setup } from './worker'

const ROOT = 'file:///w/'
/** By then the preview, which mounts after the editor, has said that it is starting. */
const PREVIEW_MOUNT_MS = 500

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
}
let current: Server | null = null

function start(key: string, filesUrl: string): Server {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  // Loading both compilers at once slows down the page and the preview, which comes first.
  const turn = new Promise((resolve) => setTimeout(resolve, PREVIEW_MOUNT_MS)).then(previewStarted)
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
    // Loading the server the first time takes a while; later requests are quick.
    timeout: 60_000,
    initializationOptions: { delegateFsRequests: true },
    extensions: [serverCompletion(), hoverTooltips(), signatureHelp(), keymap.of(jumpToDefinitionKeymap)],
    // Diagnostics come from the preview's compile, which also knows the packages.
    unhandledNotification: () => {},
  }).connect(transport)
  return { key, client, worker, send, files: new Map() }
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
 * server gets from there.
 */
export function updateLanguage(
  workspace: string,
  session: string,
  { files, editing }: { files: SessionFile[]; editing?: string },
) {
  if (current?.key !== `${workspace}/${session}`) return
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
