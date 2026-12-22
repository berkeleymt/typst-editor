import type { PagePlace } from '@/lib/api'

/**
 * The renderer's SVG carries whatever a document asks for: Typst passes a link
 * starting with `@typst:` through as an `onclick` handler, and any other link
 * as an `href`. Pages go into the editor's own page, so anything that could run
 * script is taken out first.
 *
 * A link within the document, like one in a table of contents, is an `onclick`
 * too. Only the place it names is kept, for `linkedPlace`.
 */

const SAFE_LINK = /^(https?:|mailto:|#)/i
/** Images are drawn from data URLs; an `<image>` never runs script. */
const SAFE_IMAGE = /^data:image\//i
/** Letters are drawn with `<use>`, each pointing at an outline in the same SVG. */
const SAFE_USE = /^#/
const LINK_ATTRIBUTES = new Set(['href', 'xlink:href', 'src', 'action', 'formaction'])
const DROPPED = 'script, iframe, object, embed, animate, set, animateTransform, animateMotion'

const PLACE = /^handleTypstLocation\(this, (\d+), (-?[\d.]+), (-?[\d.]+)\); return false$/

/** The pages as nodes safe to put in the page. */
export function sanitizedPages(svg: string): DocumentFragment {
  // A template's content is inert: nothing in it loads or runs while it is cleaned.
  const template = document.createElement('template')
  template.innerHTML = svg
  const content = template.content
  content.querySelectorAll(DROPPED).forEach((element) => element.remove())
  for (const element of content.querySelectorAll('*')) {
    const place = PLACE.exec(element.getAttribute('onclick') ?? '')
    if (place) element.setAttribute('data-place', place.slice(1).join(' '))
    for (const { name, value } of [...element.attributes]) {
      const lower = name.toLowerCase()
      const unsafe = lower.startsWith('on') || (LINK_ATTRIBUTES.has(lower) && !isSafeLink(element, value.trim()))
      if (unsafe) element.removeAttribute(name)
    }
  }
  return content
}

/** Where in the document a link within it goes. */
export function linkedPlace(link: Element): PagePlace | null {
  const place = link.getAttribute('data-place')
  if (!place) return null
  const [page, x, y] = place.split(' ').map(Number)
  return { page, x, y }
}

function isSafeLink(element: Element, link: string) {
  if (element.localName === 'use') return SAFE_USE.test(link)
  return SAFE_LINK.test(link) || (element.localName === 'image' && SAFE_IMAGE.test(link))
}
