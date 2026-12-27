/**
 * Turns compiled documents into one SVG per page and finds which pages
 * changed, so the page only has to redraw those.
 */
import { createTypstRenderer, type TypstRenderer } from '@myriaddreamin/typst.ts/renderer'
import rendererWasm from '@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url'

import { fetchKept } from '@/lib/kept'

import type { DrawnPage, Pages } from './protocol'

/** What the renderer's SVG ends with. A link can have `<script` in it, but never a bare quote. */
const SCRIPT = '<script type="text/javascript">'
const PAGE = '<g class="typst-page"'

/** A 53-bit hash (cyrb53) and the length. The browser's own hashes only work over HTTPS. */
function digest(text: string) {
  let [a, b] = [0xdeadbeef, 0x41c6ce57]
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return `${text.length}-${2 ** 32 * (2097151 & b) + (a >>> 0)}`
}

export class PageDrawer {
  private renderer: Promise<TypstRenderer> | undefined
  /** The pages last sent, by their SVG. */
  private keys = new Map<string, string>()
  private shared = ''

  /** Loads the renderer, if it isn't yet. */
  load() {
    this.renderer ??= (async () => {
      const renderer = createTypstRenderer()
      await renderer.init({ getModule: () => fetchKept(rendererWasm) })
      return renderer
    })()
    return this.renderer
  }

  async draw(vector: Uint8Array): Promise<Pages> {
    const renderer = await this.load()
    const svg = await renderer.renderSvg({ artifactContent: vector, format: 'vector' })
    // `<svg …>`, what the pages share, each page, then a script we don't use.
    const [drawn] = svg.split(SCRIPT)
    const [head, ...pages] = drawn.split(PAGE)

    const keys = new Map<string, string>()
    const order: string[] = []
    const added: DrawnPage[] = []
    const seen = new Map<string, number>()
    for (const page of pages) {
      // The position in the whole document; each page is drawn by itself.
      const body = page.replace(/ transform="translate\([^)]*\)"/, '')
      // Pages that look the same, such as blank ones, are told apart by their count.
      const copy = seen.get(body) ?? 0
      seen.set(body, copy + 1)
      const id = `${copy} ${body}`
      let key = this.keys.get(id)
      if (key === undefined) {
        key = digest(id)
        const size = (name: string) => Number(new RegExp(` data-page-${name}="([^"]*)"`).exec(body)?.[1])
        const [width, height] = [size('width'), size('height')]
        added.push({ key, width, height, svg: `<svg class="typst-doc" viewBox="0 0 ${width} ${height}">${PAGE}${body}</svg>` })
      }
      keys.set(id, key)
      order.push(key)
    }
    this.keys = keys

    const shared = head.slice(head.indexOf('>') + 1).replace(/<\/svg>\s*$/, '')
    const changed = shared !== this.shared
    this.shared = shared
    return { order, added, shared: changed ? `<svg>${shared}</svg>` : null }
  }
}
