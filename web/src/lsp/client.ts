/**
 * Completion, hover, signature help and go-to-definition from tinymist, which
 * runs in a worker (see `worker.ts`). One server per session, started the first
 * time a Typst file is opened and kept while the tab stays on that session.
 */
import {
  jumpToDefinitionKeymap,
  LSPClient,
  serverCompletion,
  signatureHelp,
  type Transport,
} from '@codemirror/lsp-client'
import { EditorState, type Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'

import { fileUri } from '@/typst/files'

import { completeFiles } from './files'
import { typstCode, typstSyntax } from '../lib/typst-syntax'
import { sanitizedPages } from '../preview/sanitize'
import { hoverDocs } from './hover'
import type { Refresh, Setup } from './worker'

const ROOT = 'file:///w/'

const uriOf = (path: string) => fileUri(`/w/${path}`)

type SessionFile = { path: string; blob: string }
type Server = {
  key: string
  client: LSPClient
  worker: Worker
  /** Blob id of each file in the session. */
  files: Map<string, string>
  /** The file the editor had open at the last update. */
  editing?: string
}
/** Documentation is written by whoever wrote the file, so it is cleaned as pages are. */
function safeHTML(html: string) {
  const holder = document.createElement('div')
  holder.append(sanitizedPages(html))
  return holder.innerHTML
}

let current: Server | null = null

function start(key: string, filesUrl: string): Server {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  worker.postMessage({ setup: { filesUrl } } satisfies Setup)
  const handlers = new Map<(value: string) => void, (event: MessageEvent<string>) => void>()
  const transport: Transport = {
    send: (message) => worker.postMessage(message),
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
    extensions: [serverCompletion(), hoverDocs(), signatureHelp(), keymap.of(jumpToDefinitionKeymap)],
    highlightLanguage: (name) => (name === 'typc' ? typstCode : name === 'typ' ? typstSyntax : null),
    sanitizeHTML: safeHTML,
    // Diagnostics come from the preview's compile, which also knows the packages.
    unhandledNotification: () => {},
  }).connect(transport)
  return { key, client, worker, files: new Map() }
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
    current.worker.postMessage({ refresh: changed, files: [...current.files.keys()] } satisfies Refresh)
  }
}
