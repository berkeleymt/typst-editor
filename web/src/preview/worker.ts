/**
 * Compiles a workspace's Typst files and draws the pages off the main thread,
 * so typing never waits on either. Files are read lazily from the server
 * (synchronously, which a worker may do) and kept until their blob id
 * changes; open files come from the editor's live text instead.
 */
import { mineOnly } from '../lib/conflict-markers'
import type { FsAccessModel, PackageRegistry, PackageResolveContext, PackageSpec } from '@myriaddreamin/typst.ts/internal.types'
import initCompiler from '@myriaddreamin/typst-ts-web-compiler'
import { createTypstCompiler, createTypstFontBuilder, type TypstCompiler } from '@myriaddreamin/typst.ts/compiler'
import { loadFonts, withAccessModel, withPackageRegistry } from '@myriaddreamin/typst.ts/options.init'
import compilerWasm from '@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm?url'

import { fetchBlob, fetchKept } from '@/lib/kept'
import { quiet } from '@/lib/quiet'
import { encodePath, fetchSync, localPackage, UniversePackages } from '@/typst/files'

import { PageDrawer } from './pages'
import type { Diagnostic, DiagnosticPlace, FromWorker, Target, ToWorker } from './protocol'

const post = (message: FromWorker) => self.postMessage(message)

let filesUrl = ''
/** Blob id per workspace path (no leading slash). */
let tree = new Map<string, string>()
const cache = new Map<string, { blob: string; data: Uint8Array; quoted?: string[] }>()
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
    if (!data) {
      this.missing.add(path)
      return undefined
    }
    const file = { blob, data: forTypst(path, data) }
    cache.set(path, file)
    return file.data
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
const drawer = new PageDrawer()
let compiler: TypstCompiler | undefined
/** What Typst is to read for this file. */
function forTypst(path: string, data: Uint8Array): Uint8Array {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    return data
  }
  const mine = mineOnly(text, path.endsWith('.typ'))
  return mine === text ? data : new TextEncoder().encode(mine)
}

/** What the editor has for each open or lately open file. */
const live = new Map<string, string>()
/** Files closed since, with the blob saved at that time. */
const closed = new Map<string, string>()

/** Makes Typst read this file again, or take the editor's text if it has some. */
function changed(path: string) {
  const text = live.get(path)
  if (text === undefined) compiler?.unmapShadow(`/${path}`)
  else compiler?.addSource(`/${path}`, mineOnly(text, path.endsWith('.typ')))
}

function setTree(next: typeof tree, nextUrl: string) {
  const before = tree
  const isSameSource = nextUrl === filesUrl
  tree = next
  filesUrl = nextUrl
  for (const [path, blob] of closed) {
    // Until the autosave lands, the saved content lacks what was typed last. A commit's files never had it.
    if (isSameSource && next.get(path) === blob) continue
    closed.delete(path)
    live.delete(path)
    compiler?.unmapShadow(`/${path}`)
  }
  for (const path of new Set([...before.keys(), ...next.keys()])) {
    if (before.get(path) !== next.get(path) && !live.has(path)) changed(path)
  }
  for (const path of cache.keys()) if (!next.has(path.slice(1))) cache.delete(path)
}

let bundledFonts: Uint8Array[] = []
/** The fonts Typst has now: how many bundled ones, and the blob ids of the workspace's. */
let loadedFonts = ''
const isFont = (path: string) => /\.(ttf|otf|ttc|otc)$/i.test(path)

const wantedFonts = (paths: string[]) => [bundledFonts.length, ...paths.map((path) => tree.get(path))].join()

async function updateFonts() {
  const paths = [...tree.keys()].filter(isFont)
  const wanted = wantedFonts(paths)
  if (!compiler || wanted === loadedFonts) return
  const builder = createTypstFontBuilder()
  await builder.init({ getModule: () => compilerWasm })
  // Together, and from the last visit where possible: a workspace can have dozens, and every document waits for them.
  await Promise.all(
    paths.map(async (path) => {
      const blob = tree.get(path)!
      if (cache.get(`/${path}`)?.blob === blob) return
      const data = await fetchBlob(`${filesUrl}/${encodePath(path)}`, blob).catch(() => null)
      if (data) cache.set(`/${path}`, { blob, data: forTypst(path, data) })
    }),
  )
  let complete = true
  for (const path of paths) {
    const data = files.readAll(`/${path}`)
    if (data) await builder.addFontData(data)
    else complete = false
  }
  // Of two that match equally well Typst takes the first, so the workspace's come first.
  for (const font of bundledFonts) await builder.addFontData(font)
  await builder.build(async (fonts) => compiler?.setFonts(fonts))
  // One that couldn't be read is tried again with the next compile.
  if (complete) loadedFonts = wanted
}

const fontUrl = (name: string) => `/api/typst/fonts/${name}`

async function fetchFont(url: string) {
  const response = await fetchKept(url)
  return new Uint8Array(await response.arrayBuffer())
}

/** Where to get the emoji font, while it isn't here or on its way. */
let emojiFontUrl: string | undefined

/** Gets the emoji font without holding up the pages, then draws them again with it. */
async function loadEmojiFont() {
  const url = emojiFontUrl
  if (!url) return
  emojiFontUrl = undefined
  try {
    bundledFonts.push(await fetchFont(url))
  } catch {
    // The next compile tries again.
    emojiFontUrl = url
    return
  }
  enqueue(async () => {
    // A newer compile that is on its way will have the font too.
    if (lastCompiled?.id === latest) await compile(lastCompiled.id, lastCompiled.target)
  })
}

async function loadFontFiles() {
  // The same font files the server's PDF export uses.
  const [names, emoji] = await Promise.all([
    fetch('/api/typst/fonts').then((r): Promise<string[]> => r.json()),
    fetch('/api/typst/emoji-font').then((r): Promise<string> => r.json()),
  ])
  // Not there without HTTPS; reading fails when the browser's storage is full or blocked.
  const isKept = await self.caches?.match(fontUrl(emoji)).catch(() => undefined)
  if (!isKept) emojiFontUrl = fontUrl(emoji)
  bundledFonts = await Promise.all(names.filter((name) => isKept || name !== emoji).map((name) => fetchFont(fontUrl(name))))
}

async function init() {
  // Everything downloads at once, and the compiler is compiled as it arrives.
  const loading = fetchKept(compilerWasm)
  const [module] = await Promise.all([
    Promise.all([loading, quiet()]).then(([response]) => WebAssembly.compileStreaming(response)),
    loadFontFiles(),
    quiet().then(() => drawer.load()),
  ])
  await quiet()
  const created = createTypstCompiler()
  await created.init({
    getModule: () => module,
    beforeBuild: [loadFonts(bundledFonts, { assets: false }), withAccessModel(files), withPackageRegistry(new Packages())],
  })
  compiler = created
  loadedFonts = wantedFonts([])
}

/** How much the compiler's memory may grow. It keeps what it worked out for every earlier version of the document. */
const GROWTH_LIMIT = 256 * 2 ** 20
let firstSize = 0

/** Whether a new worker should take over: a compiler can't give memory back. */
async function bloated() {
  // Already loaded, so this only returns it.
  const size = (await initCompiler()).memory.buffer.byteLength
  firstSize ||= size
  if (size - firstSize < GROWTH_LIMIT) return false
  // A new worker wouldn't know what was typed last in a closed file that isn't saved yet.
  return [...closed.keys()].every((path) => {
    const saved = files.readAll(`/${path}`)
    // The editor has `\n` for every line ending.
    return saved && new TextDecoder().decode(saved).replace(/\r\n?/g, '\n') === live.get(path)
  })
}

type RawDiagnostic = { package: string; path: string; range: string; severity: string; message: string }

/** Where a diagnostic starts and ends, counted from 0. The compiler reports `line:column-line:column`. */
function spanOf({ range }: RawDiagnostic) {
  const [start, end] = range.split('-').map((place) => {
    const [line, column] = place.split(':').map(Number)
    return { line: line || 0, column: column || 0 }
  })
  return { start, end: end ?? start }
}

/** The folder of the package a diagnostic is in, or the workspace's. */
function rootOf(d: RawDiagnostic) {
  const spec = /^@?([^/]+)\/([^:]+):(.+)$/.exec(d.package)
  if (!spec) return ''
  const [, namespace, name, version] = spec
  if (namespace === 'local') return `/${localPackage({ namespace, name, version }, (path) => tree.has(path))}`
  return `${UniversePackages.ROOT}${name}/${version}`
}

/** A line as Typst splits them, and where it starts for the editor, which has fewer kinds of line break. */
type Line = { text: string; editorLine: number; editorColumn: number }

/** The lines of the file a diagnostic is in, as the compiler read them. */
function linesOf(path: string): Line[] {
  const text = live.get(path.slice(1)) ?? new TextDecoder().decode(files.readAll(path))
  const lines: Line[] = []
  let [start, editorLine, editorStart] = [0, 1, 0]
  const add = (end: number) => lines.push({ text: text.slice(start, end), editorLine, editorColumn: start - editorStart + 1 })
  for (const { 0: ending, index } of text.matchAll(/\r\n|[\n\v\f\r\x85\u2028\u2029]/g)) {
    add(index)
    start = index + ending.length
    if (!/[\r\n]/.test(ending)) continue
    editorLine++
    editorStart = start
  }
  add(text.length)
  return lines
}

/** Part of a line by Typst's columns, which count characters; JavaScript would count an emoji as two. */
const sliceOf = (line: Line | undefined, from: number, to: number) => [...(line?.text ?? '')].slice(from, to).join('')

/** One of Typst's places as the editor counts it, from 1. */
function editorSpot(lines: Line[], { line, column }: { line: number; column: number }) {
  const at = lines[line]
  return { line: at?.editorLine ?? 1, column: (at?.editorColumn ?? 1) + sliceOf(at, 0, column).length }
}

/** The path or package name a diagnostic is about, if it is written out there in quotes. */
function quotedAt(d: RawDiagnostic, lines: Line[]): string | undefined {
  const { start, end } = spanOf(d)
  if (start.line !== end.line) return undefined
  return /^"([^"\\]*)"$/.exec(sliceOf(lines[start.line], start.column, end.column))?.[1]
}

/** A path written in the file `from`, as a path from the root. */
function resolvePath(from: string, path: string) {
  const parts: string[] = []
  for (const part of (path.startsWith('/') ? path : `${from}/../${path}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Every quoted text in some Typst source, which includes the path of each file it imports, includes or reads. */
const quotedIn = (text: string) => [...text.matchAll(/"([^"\\\n]+)"/g)].map((match) => match[1])

/**
 * Reads the files a document is made of before Typst asks for them. Typst
 * waits for each before it finds the next, which takes a round trip per file.
 * What this misses, such as a path put together in code, Typst still reads.
 */
async function loadFilesOf(main: string) {
  const seen = new Set<string>()
  const load = async (path: string): Promise<void> => {
    const blob = tree.get(path)
    if (!blob || seen.has(path)) return
    seen.add(path)
    const text = live.get(path)
    let file = cache.get(`/${path}`)
    if (text === undefined && file?.blob !== blob) {
      const response = await fetch(`${filesUrl}/${encodePath(path)}`).catch(() => null)
      const data = response?.status === 200 && (await response.arrayBuffer().catch(() => null))
      // Typst tries again itself, and says what is wrong.
      if (!data) return
      file = { blob, data: forTypst(path, new Uint8Array(data)) }
      cache.set(`/${path}`, file)
    }
    if (!path.endsWith('.typ')) return
    const quoted = text !== undefined ? quotedIn(text) : (file!.quoted ??= quotedIn(new TextDecoder().decode(file!.data)))
    await Promise.all(quoted.map((quote) => load(resolvePath(`/${path}`, quote).slice(1))))
  }
  await load(main)
}

/** Which of the missing files a diagnostic is about, if that is certain. */
function missingAt(d: RawDiagnostic, lines: Line[]): string | undefined {
  const missing = [...files.missing]
  const quoted = quotedAt(d, lines)
  const spec = /^@preview\/([^:]+):(.+)$/.exec(quoted ?? '')
  const folder = spec && `${UniversePackages.ROOT}${spec[1]}/${spec[2]}/`
  const written = quoted === undefined ? undefined : rootOf(d) + resolvePath(d.path, quoted)
  const found = missing.find((path) => (folder ? path.startsWith(folder) : path === written))
  return found ?? (missing.length === 1 ? missing[0] : undefined)
}

/** The compiler calls every file that isn't there a directory; says what is really wrong. */
function explain(d: RawDiagnostic, lines: Line[]): string {
  const wrong = 'failed to load file (is a directory)'
  if (!d.message.startsWith(wrong)) return d.message
  const path = missingAt(d, lines)
  let actual = 'file not found'
  if (path && inUniverse(path)) {
    const name = universe.failed(path)
    actual = name ? `couldn't download ${name}; the next edit tries again` : `file not found in the package (${path.slice(UniversePackages.ROOT.length)})`
  } else if (path) {
    if ([...tree.keys()].some((file) => file.startsWith(`${path.slice(1)}/`))) return d.message
    actual = `file not found (searched at ${path.slice(1)})`
  }
  return actual + d.message.slice(wrong.length)
}

/** Says what to type for a price or an email address, which Typst takes for math or a reference. */
function withEscape(message: string, d: RawDiagnostic, lines: Line[]): string {
  if (d.package || d.severity !== 'error') return message
  const { start } = spanOf(d)
  const line = lines[start.line]
  const at = sliceOf(line, start.column, start.column + 1)
  if (at === '@' && message.includes('does not exist')) return `${message}. If this is an email address or a plain @, type \\@ instead.`
  const price = 'If this is a price or a plain $, type \\$ instead.'
  if (at === '$' && message.startsWith('unclosed delimiter')) return `${message}. ${price}`
  // In "$5 for one and $10 for two", the words between the prices are read as math. Typst's own hints are about math too.
  // A dollar in a string or raw text is one already.
  const before = sliceOf(line, 0, start.column).replace(/"(\\.|[^"\\])*"|`[^`]*`/g, '')
  const isAfterPrice = /(^|[^\\])\$\.?\d[^$]*$/.test(before)
  if (isAfterPrice && message.startsWith('unknown variable')) return `${message.replace(/, hints?: .*/s, '')}. ${price}`
  return message
}

function toDiagnostics(raw: RawDiagnostic[]): Diagnostic[] {
  const list: Diagnostic[] = []
  // There can be thousands of errors in one file.
  const read = new Map<string, Line[]>()
  for (const d of raw) {
    const span = spanOf(d)
    const file = rootOf(d) + d.path
    const lines = read.get(file) ?? linesOf(file)
    read.set(file, lines)
    const [start, end] = [editorSpot(lines, span.start), editorSpot(lines, span.end)]
    const place: DiagnosticPlace = {
      path: d.path.replace(/^\//, ''),
      package: d.package || undefined,
      line: start.line,
      column: start.column,
      endLine: end.line,
      endColumn: end.column,
      message: withEscape(explain(d, lines), d, lines),
    }
    // After each error come the places that led to it, as hints.
    if (d.severity === 'hint') list.at(-1)?.trace.push(place)
    else list.push({ ...place, severity: d.severity === 'warning' ? 'warning' : 'error', trace: [] })
  }
  return list
}

let lastCompiled: { id: number; target: Target } | undefined

async function compile(id: number, target: Target) {
  if (!compiler) return
  lastCompiled = { id, target }
  const { main } = target
  post({ type: 'compiling', id })
  const started = performance.now()
  await loadFilesOf(main)
  await updateFonts()
  // Look again for what wasn't there: a file that failed to load, a package that failed to download.
  for (const path of files.missing) if (!live.has(path.slice(1))) compiler.unmapShadow(path)
  files.missing.clear()
  const { vector, diagnostics } = await compiler.runWithWorld({ mainFilePath: `/${main}`, root: '/' }, async (world) => {
    // Asked for separately: with the pages alone, the compiler leaves out warnings.
    const { diagnostics, hasError } = (await world.compile({ diagnostics: 'full' })) as {
      diagnostics?: RawDiagnostic[]
      hasError?: boolean
    }
    const vector = hasError ? undefined : (await world.vector({ diagnostics: 'full' })).result
    return { vector, diagnostics: diagnostics ?? [] }
  })
  const pages = vector ? await drawer.draw(vector) : null
  const ms = performance.now() - started
  post({ type: 'compiled', id, target, pages, diagnostics: toDiagnostics(diagnostics), ms, bloated: pages !== null && (await bloated()) })
  void loadEmojiFont()
}

let latest = 0
// One message at a time, in order: a compile must see the edits sent before it.
let queue = Promise.resolve()
function enqueue(job: () => Promise<void>) {
  queue = queue.then(job).catch((e) => post({ type: 'failed', message: e instanceof Error ? e.message : String(e) }))
}

self.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data
  if (message.type === 'compile') latest = message.id
  enqueue(async () => {
    switch (message.type) {
      case 'init':
        await init()
        post({ type: 'ready' })
        break
      case 'tree':
        setTree(new Map(message.files.map((f) => [f.path, f.blob])), message.filesUrl)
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
        // Let in what was typed during the last compile, and only compile the newest.
        await new Promise((resolve) => setTimeout(resolve))
        if (message.id === latest) await compile(message.id, message.target)
        break
    }
  })
}
