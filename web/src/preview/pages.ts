/**
 * Turns compiled documents into one SVG per page and finds which pages
 * changed, so the page only has to redraw those.
 */
import { createTypstRenderer, type TypstRenderer } from '@myriaddreamin/typst.ts/renderer'
import rendererWasm from '@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url'

import type { DrawnPage, Pages } from './protocol'

const PAGE = '<g class="typst-page"'

async function digest(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export class PageDrawer {
  private renderer: Promise<TypstRenderer> | undefined
  /** The pages last sent, by their SVG. */
  private keys = new Map<string, string>()
  private shared = ''

  private load() {
    this.renderer ??= (async () => {
      const renderer = createTypstRenderer()
      await renderer.init({ getModule: () => rendererWasm })
      return renderer
    })()
    return this.renderer
  }

  async draw(vector: Uint8Array): Promise<Pages> {
    const renderer = await this.load()
    const svg = await renderer.renderSvg({ artifactContent: vector, format: 'vector' })
    // `<svg …>`, what the pages share, each page, then a script we don't use.
    const [head, ...pages] = svg.split(PAGE)
    if (pages.length > 0) pages.push(pages.pop()!.replace(/<script[^]*$/, ''))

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
        key = await digest(id)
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
