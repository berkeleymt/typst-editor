/**
 * Compiles a workspace's Typst files off the main thread, so typing never
 * waits on a compile. Files are read lazily from the server (synchronously,
 * which a worker may do) and kept until their blob id changes; open files
 * come from the editor's live text instead.
 */
import type { FsAccessModel, PackageRegistry, PackageResolveContext, PackageSpec } from '@myriaddreamin/typst.ts/internal.types'
import { CompileFormatEnum, createTypstCompiler, type TypstCompiler } from '@myriaddreamin/typst.ts/compiler'
import { loadFonts, withAccessModel, withPackageRegistry } from '@myriaddreamin/typst.ts/options.init'
import compilerWasm from '@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm?url'

import { encodePath, fetchSync, localPackage, UniversePackages } from '@/typst/files'

import type { Diagnostic, DiagnosticPlace, FromWorker, ToWorker } from './protocol'

const post = (message: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer)

let filesUrl = ''
/** Blob id per workspace path (no leading slash). */
let tree = new Map<string, string>()
const cache = new Map<string, { blob: string; data: Uint8Array }>()
const universe = new UniversePackages()
const inUniverse = (path: string) => path.startsWith(UniversePackages.ROOT)

/** Workspace files under `/`, and unpacked packages under `UniversePackages.ROOT`. */
class WorkspaceFiles implements FsAccessModel {
  /** Paths Typst asked for that don't exist. */
  missing = new Set<string>()
  private started = new Date()

  getMTime() {
    return this.started
  }
  isFile(path: string) {
    const exists = inUniverse(path) ? universe.files.has(path) : tree.has(path.slice(1))
    if (!exists) this.missing.add(path)
    return exists
  }
  getRealPath(path: string) {
    return path
  }
  readAll(path: string) {
    if (inUniverse(path)) return universe.files.get(path)
    const blob = tree.get(path.slice(1))
    if (!blob) return undefined
    const cached = cache.get(path)
    if (cached?.blob === blob) return cached.data
    const { data } = fetchSync(`${filesUrl}/${encodePath(path.slice(1))}`)
    // Typst remembers what it read; ask for it to be read again after a failure.
    if (data) cache.set(path, { blob, data })
    else this.missing.add(path)
    return data
  }
}

/** `@local` packages are folders in the workspace; the server's PDF export finds them the same way. */
class Packages implements PackageRegistry {
  resolve(spec: PackageSpec, context: PackageResolveContext): string | undefined {
    if (spec.namespace === 'local') return `/${localPackage(spec, (path) => tree.has(path))}`
    if (spec.namespace !== 'preview') return undefined
    return universe.resolve(spec, (archive, each) => context.untar(archive, each))
  }
}

const files = new WorkspaceFiles()
let compiler: TypstCompiler | undefined
/** What the editor has for each open or lately open file. */
const live = new Map<string, string>()
/** Files closed since, with the blob saved at that time. */
const closed = new Map<string, string>()

/** Makes Typst read this file again, or take the editor's text if it has some. */
function changed(path: string) {
  const text = live.get(path)
  if (text === undefined) compiler?.unmapShadow(`/${path}`)
  else compiler?.addSource(`/${path}`, text)
}

function setTree(next: typeof tree) {
  const before = tree
  tree = next
  for (const [path, blob] of closed) {
    // Until the autosave lands, the saved content lacks what was typed last.
    if (next.get(path) === blob) continue
    closed.delete(path)
    live.delete(path)
    compiler?.unmapShadow(`/${path}`)
  }
  for (const path of new Set([...before.keys(), ...next.keys()])) {
    if (before.get(path) !== next.get(path) && !live.has(path)) changed(path)
  }
  for (const path of cache.keys()) if (!next.has(path.slice(1))) cache.delete(path)
}

async function init() {
  // The same font files the server's PDF export uses.
  const names: string[] = await fetch('/api/typst/fonts').then((r) => r.json())
  const fonts = await Promise.all(
    names.map((name) => fetch(`/api/typst/fonts/${name}`).then(async (r) => new Uint8Array(await r.arrayBuffer()))),
  )
  const created = createTypstCompiler()
  await created.init({
    getModule: () => compilerWasm,
    beforeBuild: [loadFonts(fonts, { assets: false }), withAccessModel(files), withPackageRegistry(new Packages())],
  })
  compiler = created
}

type RawDiagnostic = { package: string; path: string; range: string; severity: string; message: string }

/** The quoted path at a diagnostic, as a path from the root, if there is one. */
function quotedPath({ package: from, path, range }: RawDiagnostic): string | undefined {
  if (from) return undefined
  const text = live.get(path.slice(1)) ?? new TextDecoder().decode(files.readAll(path))
  const [line, column] = range.split(':').map(Number)
  const quoted = /^"([^"\\]*)"/.exec(text.split('\n')[line]?.slice(column) ?? '')?.[1]
  return quoted === undefined ? undefined : new URL(encodePath(quoted), `file://${encodePath(path)}`).pathname
}

/** The compiler calls every file that isn't there a directory; says what is really wrong. */
function explain(d: RawDiagnostic): string {
  const wrong = 'failed to load file (is a directory)'
  if (!d.message.startsWith(wrong)) return d.message
  const missing = [...files.missing]
  const failed = missing.filter(inUniverse).map((path) => universe.failed(path))
  const quoted = quotedPath(d)
  const path = missing.find((path) => encodePath(path) === quoted) ?? (missing.length === 1 ? missing[0] : undefined)
  let actual = 'file not found'
  if (path && inUniverse(path)) {
    const name = universe.failed(path)
    actual = name ? `couldn't download ${name}; the next edit tries again` : `file not found in the package (${path.slice(UniversePackages.ROOT.length)})`
  } else if (path) {
    if ([...tree.keys()].some((file) => file.startsWith(`${path.slice(1)}/`))) return d.message
    actual = `file not found (searched at ${path.slice(1)})`
  } else if (failed.some(Boolean) && quoted === undefined) {
    actual = `couldn't download ${failed.filter(Boolean).join(', ')}; the next edit tries again`
  }
  return actual + d.message.slice(wrong.length)
}

function toDiagnostics(raw: RawDiagnostic[]): Diagnostic[] {
  const list: Diagnostic[] = []
  for (const d of raw) {
    // The compiler reports `line:column-line:column`, counted from 0.
    const [line, column] = d.range.split('-')[0].split(':').map(Number)
    const place: DiagnosticPlace = {
      path: d.package ? `${d.package}: ${d.path}` : d.path.replace(/^\//, ''),
      line: (line || 0) + 1,
      column: (column || 0) + 1,
      message: explain(d),
    }
    // After each error come the places that led to it, as hints.
    if (d.severity === 'hint') list.at(-1)?.trace.push(place)
    else list.push({ ...place, severity: d.severity === 'warning' ? 'warning' : 'error', trace: [] })
  }
  return list
}

async function compile(id: number, main: string) {
  if (!compiler) return
  post({ type: 'compiling', id })
  const started = performance.now()
  // Look again for what wasn't there: a file that failed to load, a package that failed to download.
  for (const path of files.missing) if (!live.has(path.slice(1))) compiler.unmapShadow(path)
  files.missing.clear()
  const { result, diagnostics } = await compiler.compile({
    mainFilePath: `/${main}`,
    root: '/',
    format: CompileFormatEnum.vector,
    diagnostics: 'full',
  })
  const vector = result ?? null
  post(
    { type: 'compiled', id, vector, diagnostics: toDiagnostics(diagnostics ?? []), ms: performance.now() - started },
    vector ? [vector.buffer] : [],
  )
}

// One message at a time, in order: a compile must see the edits sent before it.
let queue = Promise.resolve()
self.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data
  queue = queue
    .then(async () => {
      switch (message.type) {
        case 'init':
          await init()
          post({ type: 'ready' })
          break
        case 'tree':
          filesUrl = message.filesUrl
          setTree(new Map(message.files.map((f) => [f.path, f.blob])))
          break
        case 'text':
          closed.delete(message.path)
          live.set(message.path, message.text)
          changed(message.path)
          break
        case 'close':
          if (tree.has(message.path)) closed.set(message.path, tree.get(message.path)!)
          else if (live.delete(message.path)) changed(message.path)
          break
        case 'compile':
          await compile(message.id, message.main)
          break
      }
    })
    .catch((e) => post({ type: 'failed', message: e instanceof Error ? e.message : String(e) }))
}
