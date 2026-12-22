/** Messages between the page and the Typst compiler worker. */

export type DiagnosticPlace = {
  /** Path in the workspace, or in `package`. */
  path: string
  /** The package it came from, if not the workspace. */
  package?: string
  /** Lines and columns are counted from 1, columns in UTF-16 units as the editor does. */
  line: number
  column: number
  endLine: number
  endColumn: number
  message: string
}

export type Diagnostic = DiagnosticPlace & {
  severity: 'error' | 'warning'
  /** How Typst got there, innermost first: the import or call that led to it. */
  trace: DiagnosticPlace[]
}

/** One page as SVG; `width` and `height` are in points. */
export type DrawnPage = { key: string; svg: string; width: number; height: number }

export type Pages = {
  /** The key of each page, in order. Pages that look the same have the same key, whichever worker drew them. */
  order: string[]
  /** The pages that weren't there last time. */
  added: DrawnPage[]
  /** Glyphs, clips and styles the pages refer to, when they changed. */
  shared: string | null
}

/** What a preview is of: a file, and whose copy of it, such as a session's id. */
export type Target = { main: string; version: string }

export type ToWorker =
  | { type: 'init' }
  /** Every file there is, with the blob id that changes when its content does. Each is read from `filesUrl/{path}`. */
  | { type: 'tree'; filesUrl: string; files: { path: string; blob: string }[] }
  /** The live text of an open file, which may be ahead of what is saved. */
  | { type: 'text'; path: string; text: string }
  /** The file is no longer open; its text stands until the saved content changes. */
  | { type: 'close'; path: string }
  | { type: 'compile'; id: number; target: Target }

export type FromWorker =
  | { type: 'ready' }
  /** Sent before each compile, since the worker can't say anything during one. */
  | { type: 'compiling'; id: number }
  | { type: 'failed'; message: string }
  /**
   * Each one builds on the one before, so none may be skipped. `pages` is null
   * when there are errors. `bloated` asks for a new worker to take over.
   */
  | { type: 'compiled'; id: number; target: Target; pages: Pages | null; diagnostics: Diagnostic[]; ms: number; bloated: boolean }
