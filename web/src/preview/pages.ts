const SVG = 'http://www.w3.org/2000/svg'

/**
 * The renderer stacks every page in one SVG. This gives each page an SVG of its
 * own, `--width` points wide in a document at most `--widest` points wide.
 */
export function separatePages(content: DocumentFragment) {
  const whole = content.querySelector('svg')
  if (!whole) return
  const pages = [...whole.querySelectorAll<SVGGElement>(':scope > g.typst-page')]
  const widest = Math.max(...pages.map((page) => Number(page.dataset.pageWidth)))
  for (const page of pages) {
    const { pageWidth, pageHeight } = page.dataset
    const sheet = document.createElementNS(SVG, 'svg')
    sheet.setAttribute('class', 'sheet')
    sheet.setAttribute('viewBox', `0 0 ${pageWidth} ${pageHeight}`)
    sheet.style.setProperty('--width', pageWidth!)
    sheet.style.setProperty('--widest', String(widest))
    page.removeAttribute('transform')
    sheet.append(page)
    whole.before(sheet)
  }
  // What's left are the letters, gradients and styles that the pages refer to. Hiding
  // it with `display: none` would break the gradients, so it takes no space instead.
  whole.removeAttribute('style')
  whole.setAttribute('class', 'shared')
}
