/** Downloads Universe packages for tinymist, which can't fetch or unpack them itself. */
import type { Spec } from '@/typst/files'

const text = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0)
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end))
}

/** The regular files in a tar archive. */
function* untar(archive: Uint8Array): Generator<[string, Uint8Array]> {
  let longName: string | undefined
  for (let at = 0; at + 512 <= archive.length && archive[at] !== 0; ) {
    const field = (start: number, length: number) => text(archive.subarray(at + start, at + start + length))
    const size = parseInt(field(124, 12).trim() || '0', 8)
    const data = archive.subarray(at + 512, at + 512 + size)
    const kind = field(156, 1)
    if (kind === 'L') {
      longName = text(data)
    } else if (kind === 'x') {
      longName = /^\d+ path=(.*)$/m.exec(new TextDecoder().decode(data))?.[1] ?? longName
    } else {
      const prefix = field(257, 5) === 'ustar' ? field(345, 155) : ''
      const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
      longName = undefined
      if (kind === '0' || kind === '') yield [name.replace(/^\.\//, ''), data]
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
}

export class LanguagePackages {
  static readonly ROOT = '/@universe/'
  readonly files = new Map<string, Uint8Array>()
  private known = new Map<string, Promise<void> | 'unpacked' | 'missing'>()
  private onUnpacked: (paths: string[]) => Promise<void>

  constructor(onUnpacked: (paths: string[]) => Promise<void>) {
    this.onUnpacked = onUnpacked
  }

  /** Where the package is, or will be once its download is done. */
  resolve({ name, version }: Spec): string | undefined {
    const dir = `${LanguagePackages.ROOT}${name}/${version}`
    if (!this.known.has(dir)) {
      const download = this.download(`${name}-${version}`, dir).then(
        (found) => void this.known.set(dir, found ? 'unpacked' : 'missing'),
        // Tried again the next time tinymist asks.
        () => void this.known.delete(dir),
      )
      this.known.set(dir, download)
    }
    return this.known.get(dir) === 'missing' ? undefined : dir
  }

  private async download(archive: string, dir: string) {
    const response = await fetch(`/api/typst/packages/preview/${archive}.tar.gz`)
    if (response.status === 404) return false
    if (!response.ok || !response.body) throw new Error(`${response.status}`)
    const tar = new Response(response.body.pipeThrough(new DecompressionStream('gzip')))
    const paths: string[] = []
    for (const [name, data] of untar(new Uint8Array(await tar.arrayBuffer()))) {
      this.files.set(`${dir}/${name}`, data)
      paths.push(`${dir}/${name}`)
    }
    await this.onUnpacked(paths)
    return true
  }

  /** Waits for the downloads under way; false if there were none. */
  async settled(): Promise<boolean> {
    const downloads = [...this.known.values()].filter((state) => state instanceof Promise)
    if (downloads.length === 0) return false
    // A slow network mustn't hold up everything else for long.
    await Promise.race([Promise.all(downloads), new Promise((resolve) => setTimeout(resolve, 5000))])
    return true
  }
}
