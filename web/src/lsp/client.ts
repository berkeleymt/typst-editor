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
import type { Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'

import { typstCode, typstSyntax } from '../lib/typst-syntax'
import { sanitizedPages } from '../preview/sanitize'
import { hoverDocs } from './hover'
import type { Refresh, Setup } from './worker'

const ROOT = 'file:///w/'

/** Documentation is written by whoever wrote the file, so it is cleaned as pages are. */
function safeHTML(html: string) {
  const holder = document.createElement('div')
  holder.append(sanitizedPages(html))
  return holder.innerHTML
}

type Server = { key: string; client: LSPClient; worker: Worker }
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
  return { key, client, worker }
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
  return serverFor(workspace, session).client.plugin(ROOT + path, 'typst')
}

/** Tells the running server, if any, that these files changed outside the editor. */
export function filesChanged(workspace: string, session: string, paths: string[]) {
  if (current?.key === `${workspace}/${session}` && paths.length > 0) {
    current.worker.postMessage({ refresh: paths } satisfies Refresh)
  }
}
