/** Reading the session's files and Universe packages from a worker. */

export const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/**
 * The `file:` URI of a path from the root, written as tinymist writes it: in
 * WebAssembly it takes a URI's path as is, without decoding, so the two must match.
 */
export const fileUri = (path: string) => new URL(`file://${path.replace(/[%#?]/g, encodeURIComponent)}`).href

/** Waits for the answer, which only a worker may do. `data` is there only when the status is 200. */
export function fetchSync(url: string): { status: number; data?: Uint8Array } {
  const request = new XMLHttpRequest()
  try {
    request.open('GET', url, false)
    request.responseType = 'arraybuffer'
    request.send(null)
  } catch {
    return { status: 0 }
  }
  return { status: request.status, data: request.status === 200 ? new Uint8Array(request.response as ArrayBuffer) : undefined }
}

type Untar = (archive: Uint8Array, each: (path: string, data: Uint8Array, mtime: number) => void) => void
export type Spec = { namespace: string; name: string; version: string }

/** Where the workspace keeps a `@local` package: `packages/<name>/<version>`, or `packages/<name>` when unversioned. */
export function localPackage({ name, version }: Spec, has: (path: string) => boolean) {
  const versioned = `packages/${name}/${version}`
  return has(`${versioned}/typst.toml`) ? versioned : `packages/${name}`
}

/** `@preview` packages, downloaded through the server's cache and unpacked in memory. */
export class UniversePackages {
  /** No workspace file is under `.git`: git doesn't allow it. */
  static readonly ROOT = '/.git/universe/'
  /** Every unpacked file, by its path under `ROOT`. */
  readonly files = new Map<string, Uint8Array>()
  private known = new Map<string, 'unpacked' | 'missing'>()

  /**
   * The package's folder, or undefined if Universe has no such package. When
   * the download fails the folder is empty, and the next `resolve` tries again.
   */
  resolve({ name, version }: Spec, untar: Untar, onUnpacked?: (paths: string[]) => void): string | undefined {
    const dir = `${UniversePackages.ROOT}${name}/${version}`
    if (!this.known.has(dir)) {
      const { status, data } = fetchSync(`/api/typst/packages/preview/${name}-${version}.tar.gz`)
      if (data) {
        const paths: string[] = []
        untar(data, (path, content) => {
          const full = `${dir}/${path.replace(/^\.\//, '')}`
          this.files.set(full, content)
          paths.push(full)
        })
        this.known.set(dir, 'unpacked')
        onUnpacked?.(paths)
      } else if (status === 404) {
        this.known.set(dir, 'missing')
      }
    }
    return this.known.get(dir) === 'missing' ? undefined : dir
  }

  /** The package a path under `ROOT` belongs to, as Typst writes it, if its download failed. */
  failed(path: string): string | undefined {
    const [name, version] = path.slice(UniversePackages.ROOT.length).split('/')
    if (this.known.has(`${UniversePackages.ROOT}${name}/${version}`)) return undefined
    return `@preview/${name}:${version}`
  }
}
