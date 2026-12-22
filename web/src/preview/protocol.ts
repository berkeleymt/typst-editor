/** Messages between the page and the Typst compiler worker. */

export type Diagnostic = {
  severity: 'error' | 'warning'
  /** Path in the workspace, or the package it came from. */
  path: string
  /** Where it starts, both counted from 1. */
  line: number
  column: number
  message: string
}

export type ToWorker =
  | { type: 'init'; workspace: string; session: string }
  /** Every file in the session, with the blob id that changes when its content does. */
  | { type: 'tree'; files: { path: string; blob: string }[] }
  /** The live text of an open file, which may be ahead of what is saved. */
  | { type: 'text'; path: string; text: string }
  /** The file is no longer open; use the saved content again. */
  | { type: 'close'; path: string }
  | { type: 'compile'; id: number; main: string }

export type FromWorker =
  | { type: 'ready' }
  | { type: 'failed'; message: string }
  | { type: 'compiled'; id: number; vector: Uint8Array | null; diagnostics: Diagnostic[]; ms: number }
