/**
 * Compiles the session's Typst files off the main thread, so typing never
 * waits on a compile. Files are read lazily from the server (synchronously,
 * which a worker may do) and kept until their blob id changes; open files
 * come from the editor's live text instead.
 */
import type { FsAccessModel, PackageRegistry, PackageResolveContext, PackageSpec } from '@myriaddreamin/typst.ts/internal.types'
import { CompileFormatEnum, createTypstCompiler, type TypstCompiler } from '@myriaddreamin/typst.ts/compiler'
import { MemoryAccessModel } from '@myriaddreamin/typst.ts/fs/memory'
import { loadFonts, withAccessModel, withPackageRegistry } from '@myriaddreamin/typst.ts/options.init'
import compilerWasm from '@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm?url'

import type { Diagnostic, FromWorker, ToWorker } from './protocol'

const post = (message: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer)

let filesUrl = ''
/** Blob id per workspace path (no leading slash). */
let tree = new Map<string, string>()
const cache = new Map<string, { blob: string; data: Uint8Array; mtime: Date }>()
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

function fetchSync(url: string): Uint8Array | undefined {
  const request = new XMLHttpRequest()
  request.open('GET', url, false)
  request.responseType = 'arraybuffer'
  request.send(null)
  return request.status === 200 ? new Uint8Array(request.response as ArrayBuffer) : undefined
}

/** Session files under `/`, and unpacked packages under `/@memory/`. */
class SessionFiles implements FsAccessModel {
  memory = new MemoryAccessModel()

  private load(path: string) {
    const blob = tree.get(path.slice(1))
    if (!blob) return undefined
    const cached = cache.get(path)
    if (cached?.blob === blob) return cached
    const data = fetchSync(`${filesUrl}/${encodePath(path.slice(1))}`)
    if (!data) return undefined
    const entry = { blob, data, mtime: new Date() }
    cache.set(path, entry)
    return entry
  }

  getMTime(path: string) {
    return path.startsWith('/@memory/') ? this.memory.getMTime(path) : this.load(path)?.mtime
  }
  isFile(path: string) {
    return path.startsWith('/@memory/') ? this.memory.mData.has(path) : tree.has(path.slice(1))
  }
  getRealPath(path: string) {
    return path
  }
  readAll(path: string) {
    return path.startsWith('/@memory/') ? this.memory.readAll(path) : this.load(path)?.data
  }
}

/**
 * `@preview` packages come from Typst Universe through the server's cache.
 * `@local` packages are folders in the workspace: `packages/<name>/<version>/`,
 * or `packages/<name>/` for one that isn't versioned by folder.
 */
class Packages implements PackageRegistry {
  private unpacked = new Map<string, string | undefined>()
  private files: SessionFiles

  constructor(files: SessionFiles) {
    this.files = files
  }

  resolve(spec: PackageSpec, context: PackageResolveContext): string | undefined {
    if (spec.namespace === 'local') {
      const versioned = `packages/${spec.name}/${spec.version}`
      return tree.has(`${versioned}/typst.toml`) ? `/${versioned}` : `/packages/${spec.name}`
    }
    if (spec.namespace !== 'preview') return undefined

    const key = `${spec.name}-${spec.version}`
    if (!this.unpacked.has(key)) {
      const archive = fetchSync(`/api/typst/packages/preview/${key}.tar.gz`)
      const dir = `/@memory/packages/preview/${spec.name}/${spec.version}`
      if (archive) {
        context.untar(archive, (path, data, mtime) => this.files.memory.insertFile(`${dir}/${path}`, data, new Date(mtime)))
      }
      this.unpacked.set(key, archive ? dir : undefined)
    }
    return this.unpacked.get(key)
  }
}

let compiler: TypstCompiler | undefined
const shadowed = new Set<string>()

async function init(workspace: string, session: string) {
  filesUrl = `/api/w/${workspace}/sessions/${session}/files`
  // The same font files the server's PDF export uses.
  const count: number = await fetch('/api/typst/fonts').then((r) => r.json())
  const fonts = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      fetch(`/api/typst/fonts/${i}`).then(async (r) => new Uint8Array(await r.arrayBuffer())),
    ),
  )
  const files = new SessionFiles()
  const created = createTypstCompiler()
  await created.init({
    getModule: () => compilerWasm,
    beforeBuild: [loadFonts(fonts, { assets: false }), withAccessModel(files), withPackageRegistry(new Packages(files))],
  })
  compiler = created
}

async function compile(id: number, main: string) {
  if (!compiler) return
  const started = performance.now()
  const { result, diagnostics } = await compiler.compile({
    mainFilePath: `/${main}`,
    root: '/',
    format: CompileFormatEnum.vector,
    diagnostics: 'full',
  })
  const vector = result ?? null
  post(
    {
      type: 'compiled',
      id,
      vector,
      diagnostics: (diagnostics ?? []).map((d): Diagnostic => {
        // The compiler reports `line:column-line:column`, counted from 0.
        const [line, column] = d.range.split('-')[0].split(':').map(Number)
        return {
          severity: d.severity.toLowerCase().includes('warn') ? 'warning' : 'error',
          path: d.package ? `${d.package}: ${d.path}` : d.path.replace(/^\//, ''),
          line: (line || 0) + 1,
          column: (column || 0) + 1,
          message: d.message,
        }
      }),
      ms: performance.now() - started,
    },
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
          await init(message.workspace, message.session)
          post({ type: 'ready' })
          break
        case 'tree':
          tree = new Map(message.files.map((f) => [f.path, f.blob]))
          break
        case 'text':
          compiler?.addSource(`/${message.path}`, message.text)
          shadowed.add(message.path)
          break
        case 'close':
          if (shadowed.delete(message.path)) compiler?.unmapShadow(`/${message.path}`)
          break
        case 'compile':
          await compile(message.id, message.main)
          break
      }
    })
    .catch((e) => post({ type: 'failed', message: e instanceof Error ? e.message : String(e) }))
}
