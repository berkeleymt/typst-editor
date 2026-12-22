import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type * as Y from 'yjs'

import type { FileEntry, PagePlace, SourcePlace } from '@/lib/api'

import { Spinner } from '../ui/feedback'
import { IconButton } from '../ui/button'
import { FitWidth, ZoomIn, ZoomOut } from '../ui/icons'
import { PaneHeader } from '../ui/pane'
import { shared } from '../ui/styles'
import { color, radius, text } from '../ui/tokens.stylex'

import type { Diagnostic, FromWorker, Pages, ToWorker } from './protocol'
import { linkedPlace, sanitizedPages } from './sanitize'

const STYLE = `
  :host > .shared { position: absolute; width: 0; height: 0; }
  .pages { display: flex; flex-direction: column; align-items: center; gap: 16px; }
  .sheet {
    flex-shrink: 0;
    /* Without a --point, the widest page fills the width there is. */
    width: calc(var(--width) * var(--point, 100% / var(--widest)));
    background: white;
    box-shadow: 0 0 0 1px rgb(0 0 0 / 11%);
    /* Pages out of sight aren't laid out until they are scrolled to. */
    content-visibility: auto;
  }
  .sheet > svg { display: block; width: 100%; height: 100%; }
`

/**
 * The pages on screen. Typst's pages carry styles for any `svg` (like
 * `fill: none`), so they are drawn in a shadow root where those can't reach
 * the rest of the app.
 */
class Sheets {
  /** The glyphs and clips every page points at. */
  private shared = document.createElement('div')
  private sheets = new Map<number, HTMLElement>()
  private pages = document.createElement('div')

  constructor(host: HTMLElement) {
    const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = STYLE
    this.shared.className = 'shared'
    this.pages.className = 'pages'
    root.replaceChildren(style, this.shared, this.pages)
  }

  /** Puts the new pages in, leaving the ones that look the same alone. */
  show({ order, added, shared }: Pages) {
    const unused = shared === null ? [] : this.share(sanitizedPages(shared))
    for (const { key, svg, width, height } of added) {
      const sheet = document.createElement('div')
      sheet.className = 'sheet'
      Object.assign(sheet.dataset, { width, height })
      sheet.style.setProperty('--width', String(width))
      sheet.style.aspectRatio = `${width} / ${height}`
      sheet.append(sanitizedPages(svg))
      this.sheets.set(key, sheet)
    }
    const kept = new Set(order)
    for (const [key, sheet] of this.sheets) {
      if (kept.has(key)) continue
      sheet.remove()
      this.sheets.delete(key)
    }
    order.forEach((key, i) => {
      const sheet = this.sheets.get(key)!
      if (this.pages.children[i] !== sheet) this.pages.insertBefore(sheet, this.pages.children[i] ?? null)
    })
    this.pages.style.setProperty('--widest', String(Math.max(...this.all().map((sheet) => Number(sheet.dataset.width)))))
    // Only now that the pages that used them are gone.
    for (const def of unused) def.remove()
  }

  /**
   * Adds only what isn't there yet: replacing a glyph redraws every page that
   * has it. Returns what is no longer used.
   */
  private share(next: DocumentFragment): Element[] {
    const defs = this.shared.querySelector('defs')
    if (!defs) {
      this.shared.replaceChildren(next)
      return []
    }
    this.shared.querySelectorAll('style').forEach((style, i) => {
      const css = next.querySelectorAll('style')[i]?.textContent ?? ''
      if (style.textContent !== css) style.textContent = css
    })
    const unused = new Map([...this.shared.querySelectorAll('defs > [id]')].map((def) => [def.id, def]))
    for (const def of next.querySelectorAll('defs > [id]')) {
      if (!unused.delete(def.id)) defs.append(def)
    }
    return [...unused.values()]
  }

  /** Shows nothing until the next pages, which may include some of these. */
  clear() {
    this.pages.replaceChildren()
  }

  all() {
    return [...this.pages.children] as HTMLElement[]
  }
}

type Props = {
  /** Where the files are read from: a session's or a commit's. */
  filesUrl: string
  files: FileEntry[]
  /** Whose files they are, such as a session's id. Pages of one version are never left showing for another. */
  version: string
  /** The file to compile. */
  main: string
  /** The open file's live text, when it is being edited. */
  live: { path: string; text: Y.Text } | null
  /** A spot on a page was clicked. */
  onClickPage?: (place: PagePlace) => void
  /** Scroll to this spot and mark it; a new object each time. */
  reveal?: PagePlace | null
  /** An error or warning was chosen. */
  onOpenProblem?: (place: SourcePlace) => void
  /** Called when the number of errors changes. */
  onErrors?: (count: number) => void
  /** Buttons at the end of the header. */
  actions?: ReactNode
}

/** How long one compile may take before the worker is taken to be stuck; as long as the server gives a PDF. */
const COMPILE_LIMIT_MS = 30_000

const ZOOM_STEP = 1.2
const MIN_ZOOM = 0.25
const MAX_ZOOM = 6

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  scroller: { position: 'relative', flexGrow: 1, minHeight: 0, overflow: 'auto', padding: 16, backgroundColor: color.window },
  zoomed: (zoom: number) => ({ width: 'max-content', minWidth: '100%', '--point': `${zoom}px` }),
  marker: {
    position: 'absolute',
    width: 12,
    height: 12,
    translate: '-50% -50%',
    borderRadius: radius.full,
    backgroundColor: color.accentText,
    boxShadow: `0 0 0 4px ${color.accentSoft}`,
    opacity: 0,
    pointerEvents: 'none',
  },
  note: { display: 'flex', alignItems: 'center', gap: 6, color: color.ink3, fontSize: text.small, whiteSpace: 'nowrap' },
  bad: { color: color.bad },
  warn: { color: color.warn },
  problems: { flexShrink: 0, maxHeight: 160, overflow: 'auto', padding: 4, borderTopWidth: 1, borderColor: color.line, fontSize: text.small },
  problem: { display: 'block', width: '100%', paddingBlock: 3, paddingInline: 8, borderRadius: radius.inner, textAlign: 'start', backgroundColor: { default: 'transparent', ':hover': color.hover } },
  still: { backgroundColor: 'transparent' },
  place: { color: color.ink3 },
  trace: { display: 'block', paddingInlineStart: 16, color: color.ink3 },
})

type Status = { state: 'starting' } | { state: 'ok'; ms: number } | { state: 'failed'; message: string }

export function Preview({ filesUrl, files, version, main, live, onClickPage, reveal, onOpenProblem, onErrors, actions }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const worker = useRef<Worker>(null)
  const latest = useRef(0)
  // The version and file being compiled, and the first compile of them.
  const asked = useRef('')
  const first = useRef(0)
  // The compile whose pages are on screen.
  const shown = useRef(0)
  const sheets = useRef<Sheets>(null)
  const [ready, setReady] = useState(false)
  // A crash leaves the compiler unusable, and a compile can't be interrupted, so
  // either ends the worker. The next change starts another: trying the same
  // document again would only end that one too.
  const [run, setRun] = useState(0)
  const stopped = useRef(false)
  const revive = useRef(() => {
    if (!stopped.current) return
    stopped.current = false
    setStatus({ state: 'starting' })
    setRun((n) => n + 1)
  })
  const [status, setStatus] = useState<Status>({ state: 'starting' })
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([])

  useEffect(() => {
    const created = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    worker.current = created
    let drawn: Sheets | undefined
    const send = (message: ToWorker) => created.postMessage(message)
    let compiling = latest.current
    let timer: number | undefined
    // Without new pages the last good ones stay, but only those of the same document.
    const clearOthers = () => {
      if (shown.current < first.current) sheets.current?.clear()
    }
    const stop = (message: string) => {
      window.clearTimeout(timer)
      created.terminate()
      worker.current = null
      stopped.current = true
      setReady(false)
      setStatus({ state: 'failed', message })
      clearOthers()
      // What stopped it has been changed since.
      if (latest.current > compiling) revive.current()
    }
    created.onerror = (event) => stop(event.message || "the compiler didn't load")
    created.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'ready') return setReady(true)
      if (data.type === 'failed') return stop(data.message)
      if (data.type === 'compiling') {
        compiling = data.id
        timer = window.setTimeout(() => stop('the document takes too long to compile'), COMPILE_LIMIT_MS)
        return
      }
      window.clearTimeout(timer)
      const current = data.id >= first.current
      if (current) {
        setDiagnostics(data.diagnostics)
        setStatus({ state: 'ok', ms: data.ms })
      }
      // A new worker starts over with all the pages.
      if (data.pages) {
        drawn ??= sheets.current = new Sheets(container.current!)
        // The worker counts on these being known here, even if newer ones are on their way.
        drawn.show(data.pages)
        shown.current = data.id
      } else if (current) {
        clearOthers()
      }
    }
    send({ type: 'init' })
    return () => {
      window.clearTimeout(timer)
      created.terminate()
      worker.current = null
      setReady(false)
    }
  }, [run])

  // Compiles once after everything that changed together has been sent: a new
  // worker must not compile the saved text before it has the live text.
  const source = useRef({ main, version })
  const scheduled = useRef(false)
  const compile = useRef(() => {
    if (scheduled.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      if (stopped.current) return revive.current()
      const { main, version } = source.current
      latest.current++
      const asking = `${version}:${main}`
      if (asking !== asked.current) first.current = latest.current
      asked.current = asking
      worker.current?.postMessage({ type: 'compile', id: latest.current, main } satisfies ToWorker)
    })
  })
  useEffect(() => {
    source.current = { main, version }
  }, [main, version])

  // What a compile reads besides the live text. Saving the open file only catches
  // up with that text, so it changes nothing here.
  const saved = useMemo(
    () => files.map(({ path, blob }) => (path === live?.path ? path : `${path} ${blob}`)).join('\n'),
    [files, live?.path],
  )
  useEffect(() => revive.current(), [filesUrl, saved, main])

  // Saved files changed (an autosave, an upload, someone else's edit to another file).
  useEffect(() => {
    if (!ready) return
    const tree = files.map(({ path, blob }) => ({ path, blob }))
    worker.current?.postMessage({ type: 'tree', filesUrl, files: tree } satisfies ToWorker)
  }, [ready, filesUrl, files])
  useEffect(() => {
    if (ready) compile.current()
  }, [ready, filesUrl, saved, version, main])

  // The open file: recompile on every edit, ahead of the autosave.
  useEffect(() => {
    if (!live) return
    const { path, text } = live
    if (!ready) {
      const changed = () => revive.current()
      text.observe(changed)
      return () => text.unobserve(changed)
    }
    const push = () => {
      worker.current?.postMessage({ type: 'text', path, text: text.toString() } satisfies ToWorker)
      compile.current()
    }
    push()
    text.observe(push)
    return () => {
      text.unobserve(push)
      worker.current?.postMessage({ type: 'close', path } satisfies ToWorker)
    }
  }, [ready, live])

  /** Pixels per point, or null to fit the pages to the width. */
  const [zoom, setZoom] = useState<number | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const marker = useRef<HTMLDivElement>(null)
  /** Where a page is on screen, and how many pixels a point on it takes. */
  function measure(sheet: HTMLElement) {
    const box = sheet.getBoundingClientRect()
    return { box, scale: box.width / Number(sheet.dataset.width) }
  }

  /** Pixels per point on screen now; 0 while the preview is hidden, null without pages. */
  function scaleNow() {
    const first = sheets.current?.all()[0]
    return first ? measure(first).scale : null
  }

  function zoomBy(factor: number) {
    const now = scaleNow()
    if (!now) return
    // Fitted pages can be past the limits already; zooming in must not shrink them, nor zooming out grow them.
    const next = factor > 1 ? Math.max(now, Math.min(MAX_ZOOM, now * factor)) : Math.min(now, Math.max(MIN_ZOOM, now * factor))
    if (next !== now) setZoom(next)
  }

  // Whether zoomed or fitted to a new width, the middle of the view stays on the same spot, and the top stays the top.
  useEffect(() => {
    const [view, content] = [scroller.current, container.current]
    if (!view || !content) return
    // The spot is noted before the size changes: by the time the change is
    // seen, a shorter document may have moved the scroll position.
    let spot: { scale: number; page: number; x: number; y: number; atTop: boolean } | null = null
    const middle = () => {
      const box = view.getBoundingClientRect()
      return { x: box.left + view.clientWidth / 2, y: box.top + view.clientHeight / 2 }
    }
    const resized = (scale: number) => spot !== null && Math.abs(scale / spot.scale - 1) > 0.001
    const note = () => {
      const scale = scaleNow()
      if (scale === null) spot = null
      if (!scale || resized(scale)) return
      const { x, y } = middle()
      const boxes = sheets.current!.all().map((sheet) => sheet.getBoundingClientRect())
      const page = Math.max(0, boxes.findLastIndex((box) => box.top <= y))
      const box = boxes[page]
      spot = { scale, page, x: (x - box.left) / box.width, y: (y - box.top) / box.height, atTop: view.scrollTop === 0 }
    }
    const observer = new ResizeObserver(() => {
      const scale = scaleNow()
      const sheet = spot && sheets.current?.all()[spot.page]
      if (scale && spot && sheet && resized(scale)) {
        const { x, y } = middle()
        const box = sheet.getBoundingClientRect()
        view.scrollBy({
          left: box.left + spot.x * box.width - x,
          top: spot.atTop ? -view.scrollTop : box.top + spot.y * box.height - y,
        })
      }
      if (scale) spot = null
      note()
    })
    observer.observe(content)
    view.addEventListener('scroll', note, { passive: true })
    return () => {
      observer.disconnect()
      view.removeEventListener('scroll', note)
    }
  }, [])

  const pressed = useRef({ x: 0, y: 0 })

  function onClick(event: React.MouseEvent) {
    // Events from inside the shadow root name only its host as their target.
    const link = event.nativeEvent.composedPath().find((node) => node instanceof Element && node.hasAttribute('data-place'))
    const place = link && linkedPlace(link as Element)
    if (place) event.preventDefault()
    if (event.shiftKey) return
    // Selecting text in the preview isn't a click. Chrome only shows a shadow root's selection through the root.
    const root = container.current?.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null | undefined
    const selection = root?.getSelection?.() ?? window.getSelection()
    if (selection && !selection.isCollapsed) return
    if (Math.hypot(event.clientX - pressed.current.x, event.clientY - pressed.current.y) > 4) return
    if (place) return show(place)
    if (!onClickPage) return
    for (const [index, sheet] of sheets.current?.all().entries() ?? []) {
      const { box, scale } = measure(sheet)
      const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom
      if (inside) return onClickPage({ page: index + 1, x: (event.clientX - box.left) / scale, y: (event.clientY - box.top) / scale })
    }
  }

  /** Scrolls to a place on a page and marks it. */
  function show(place: PagePlace) {
    const sheet = sheets.current?.all()[place.page - 1]
    if (!sheet || !scroller.current || !marker.current) return
    const { box: page, scale } = measure(sheet)
    const box = scroller.current.getBoundingClientRect()
    const top = page.top + place.y * scale - box.top + scroller.current.scrollTop
    const left = page.left + place.x * scale - box.left + scroller.current.scrollLeft
    scroller.current.scrollTo({ top: top - box.height / 2, behavior: 'smooth' })
    // A dot that fades out, restarted for each reveal.
    Object.assign(marker.current.style, { top: `${top}px`, left: `${left}px` })
    marker.current.getAnimations().forEach((a) => a.cancel())
    marker.current.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], { duration: 1600 })
  }
  useEffect(() => {
    if (reveal) show(reveal)
  }, [reveal])

  const errors = diagnostics.filter((d) => d.severity === 'error').length
  useEffect(() => onErrors?.(errors), [onErrors, errors])

  const zoomed = stylex.props(zoom !== null && styles.zoomed(zoom))

  return (
    <div {...stylex.props(styles.root)}>
      <PaneHeader flush tinted title={main}>
        {status.state === 'starting' && (
          <span role="status" {...stylex.props(styles.note)}>
            <Spinner size={11} />
            Starting…
          </span>
        )}
        {zoom !== null && (
          <IconButton label="Fit to width" size="sm" onPress={() => setZoom(null)}>
            <FitWidth size={15} />
          </IconButton>
        )}
        <IconButton label="Zoom out" size="sm" onPress={() => zoomBy(1 / ZOOM_STEP)}>
          <ZoomOut size={15} />
        </IconButton>
        <IconButton label="Zoom in" size="sm" onPress={() => zoomBy(ZOOM_STEP)}>
          <ZoomIn size={15} />
        </IconButton>
        {actions}
      </PaneHeader>
      <div ref={scroller} {...stylex.props(styles.scroller)}>
        <div
          ref={container}
          onPointerDown={(event) => (pressed.current = { x: event.clientX, y: event.clientY })}
          onClick={onClick}
          {...zoomed}
          className={`typst-pages ${zoomed.className ?? ''}`}
        />
        <div ref={marker} aria-hidden {...stylex.props(styles.marker)} />
      </div>
      {(diagnostics.length > 0 || status.state === 'failed') && (
        <ul aria-label="Problems" {...stylex.props(styles.problems)}>
          {status.state === 'failed' && <li {...stylex.props(styles.problem, styles.bad)}>The preview failed: {status.message}</li>}
          {diagnostics.map((d, i) => {
            const text = (
              <>
                <span {...stylex.props(shared.inlineCode, styles.place)}>
                  {d.package && `${d.package}: `}
                  {d.path}:{d.line}
                </span>{' '}
                {d.message}
                {d.trace.map((t, j) => (
                  <span key={j} {...stylex.props(styles.trace)}>
                    from {t.package && `${t.package}: `}
                    {t.path}:{t.line} ({t.message})
                  </span>
                ))}
              </>
            )
            const look = [styles.problem, d.severity === 'error' ? styles.bad : styles.warn]
            return (
              <li key={i}>
                {/* A package's files can't be opened here. */}
                {d.package ? (
                  <div {...stylex.props(look, styles.still)}>{text}</div>
                ) : (
                  <button type="button" onClick={() => onOpenProblem?.({ path: d.path, line: d.line, column: d.column })} {...stylex.props(look)}>
                    {text}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
