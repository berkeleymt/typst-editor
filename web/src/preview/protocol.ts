/** Messages between the page and the Typst compiler worker. */

export type Diagnostic = {
  severity: 'error' | 'warning'
  /** Path in the workspace, or in `package`. */
  path: string
  /** The package it came from, if not the workspace. */
  package?: string
  /** Where it starts, both counted from 1. */
  line: number
  column: number
  message: string
}

export type ToWorker =
  | { type: 'init' }
  /** Every file there is, with the blob id that changes when its content does. Each is read from `filesUrl/{path}`. */
  | { type: 'tree'; filesUrl: string; files: { path: string; blob: string }[] }
  /** The live text of an open file, which may be ahead of what is saved. */
  | { type: 'text'; path: string; text: string }
  /** The file is no longer open; its text stands until the saved content changes. */
  | { type: 'close'; path: string }
  | { type: 'compile'; id: number; main: string }

export type FromWorker =
  | { type: 'ready' }
  /** Sent before each compile, since the worker can't say anything during one. */
  | { type: 'compiling'; id: number }
  | { type: 'failed'; message: string }
  | { type: 'compiled'; id: number; vector: Uint8Array | null; diagnostics: Diagnostic[]; ms: number }
