import { createTypstRenderer, type TypstRenderer } from '@myriaddreamin/typst.ts/renderer'
import rendererWasm from '@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url'
import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type * as Y from 'yjs'

import type { FileEntry, PagePlace, SourcePlace } from '@/lib/api'

import { IconButton } from '../ui/button'
import { Spinner } from '../ui/feedback'
import { FitWidth, ZoomIn, ZoomOut } from '../ui/icons'
import { PaneHeader } from '../ui/pane'
import { shared } from '../ui/styles'
import { color, radius, text } from '../ui/tokens.stylex'

import type { Diagnostic, FromWorker, ToWorker } from './protocol'
import { separatePages } from './pages'
import { linkedPlace, sanitizedPages } from './sanitize'

let rendererPromise: Promise<TypstRenderer> | undefined
function getRenderer() {
  rendererPromise ??= (async () => {
    const renderer = createTypstRenderer()
    await renderer.init({ getModule: () => rendererWasm })
    return renderer
  })()
  return rendererPromise
}

// Typst's pages carry styles for any `svg` (like `fill: none`), so they are drawn in
// a shadow root where those can't reach the rest of the app.
const pageStyle = () => {
  const style = document.createElement('style')
  // Without a `--point`, the widest page fills the width there is.
  style.textContent = `
    .sheet { flex-shrink: 0; width: calc(var(--width) * var(--point, 100% / var(--widest))); height: auto; background: white; box-shadow: 0 0 0 1px rgb(0 0 0 / 11%); }
    .shared { position: absolute; width: 0; height: 0; }
  `
  return style
}

const shadowOf = (host: HTMLElement) => host.shadowRoot ?? host.attachShadow({ mode: 'open' })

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
  /** Pixels per point, or null to fit the pages to the width. */
  zoom: number | null
  onZoom: (zoom: number | null) => void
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
  pages: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 },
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
})

type Status = { state: 'starting' } | { state: 'ok'; ms: number } | { state: 'failed'; message: string }

export function Preview({ filesUrl, files, version, main, live, onClickPage, reveal, onOpenProblem, onErrors, zoom, onZoom, actions }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const worker = useRef<Worker>(null)
  const latest = useRef(0)
  // The renderer can only draw one document at a time; newer pages wait their turn.
  const drawing = useRef<Promise<unknown>>(Promise.resolve())
  // The version and file being compiled, and those of the pages on screen.
  const asked = useRef('')
  const drawn = useRef('')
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
    const send = (message: ToWorker) => created.postMessage(message)
    let compiling = latest.current
    let timer: number | undefined
    // Without new pages the last good ones stay, but only those of the same document.
    const clearOthers = () => {
      if (drawn.current !== asked.current) container.current?.shadowRoot?.replaceChildren()
    }
    const stop = (message: string) => {
      window.clearTimeout(timer)
      created.terminate()
      worker.current = null
      stopped.current = true
      setReady(false)
      setStatus({ state: 'failed', message })
      drawing.current = drawing.current.then(clearOthers)
      // What stopped it has been changed since.
      if (latest.current > compiling) revive.current()
    }
    created.onerror = (event) => stop(event.message || "the compiler didn't load")
    created.onmessage = async ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'ready') return setReady(true)
      if (data.type === 'failed') return stop(data.message)
      if (data.type === 'compiling') {
        compiling = data.id
        timer = window.setTimeout(() => stop('the document takes too long to compile'), COMPILE_LIMIT_MS)
        return
      }
      window.clearTimeout(timer)
      if (data.id === latest.current) {
        setDiagnostics(data.diagnostics)
        setStatus({ state: 'ok', ms: data.ms })
        const { id, vector } = data
        const from = asked.current
        if (!vector) {
          drawing.current = drawing.current.then(() => {
            if (id === latest.current) clearOthers()
          })
          return
        }
        drawing.current = drawing.current
          .then(async () => {
            const renderer = await getRenderer()
            // Skip pages that a newer compile has already replaced.
            if (id !== latest.current || !container.current) return
            const svg = await renderer.renderSvg({ artifactContent: vector, format: 'vector' })
            if (!container.current) return
            const content = sanitizedPages(svg)
            separatePages(content)
            shadowOf(container.current).replaceChildren(pageStyle(), content)
            drawn.current = from
          })
          .catch((e) => setStatus({ state: 'failed', message: e instanceof Error ? e.message : String(e) }))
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
      asked.current = `${version}:${main}`
      worker.current?.postMessage({ type: 'compile', id: ++latest.current, main } satisfies ToWorker)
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

  const scroller = useRef<HTMLDivElement>(null)
  const marker = useRef<HTMLDivElement>(null)
  const pages = () => [...(container.current?.shadowRoot?.querySelectorAll<SVGGElement>('g.typst-page') ?? [])]

  /** Pixels per point on screen now, or null without pages. */
  const scale = () => pages()[0]?.getScreenCTM()?.a ?? null

  function zoomBy(factor: number) {
    const now = scale()
    if (now) onZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, now * factor)))
  }

  // Whether zoomed or fitted to a new width, the middle of the view stays on the same spot.
  useEffect(() => {
    const [view, content] = [scroller.current, container.current]
    if (!view || !content) return
    let before = { scale: scale(), width: content.offsetWidth, height: content.offsetHeight }
    const observer = new ResizeObserver(() => {
      const after = { scale: scale(), width: content.offsetWidth, height: content.offsetHeight }
      if (before.scale && after.scale && before.scale !== after.scale) {
        const [x, y] = [view.clientWidth / 2, view.clientHeight / 2]
        view.scrollTo({
          left: ((view.scrollLeft + x) * after.width) / before.width - x,
          top: ((view.scrollTop + y) * after.height) / before.height - y,
        })
      }
      before = after
    })
    observer.observe(content)
    return () => observer.disconnect()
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
    for (const [index, page] of pages().entries()) {
      const matrix = page.getScreenCTM()?.inverse()
      if (!matrix) continue
      // The page's own coordinates are points from its top left.
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix)
      const inside =
        point.x >= 0 && point.y >= 0 && point.x <= Number(page.dataset.pageWidth) && point.y <= Number(page.dataset.pageHeight)
      if (inside) return onClickPage({ page: index + 1, x: point.x, y: point.y })
    }
  }

  /** Scrolls to a place on a page and marks it. */
  function show(place: PagePlace) {
    const matrix = pages()[place.page - 1]?.getScreenCTM()
    if (!matrix || !scroller.current || !marker.current) return
    const spot = new DOMPoint(place.x, place.y).matrixTransform(matrix)
    const box = scroller.current.getBoundingClientRect()
    const top = spot.y - box.top + scroller.current.scrollTop
    const left = spot.x - box.left + scroller.current.scrollLeft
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

  const sheets = stylex.props(styles.pages, zoom !== null && styles.zoomed(zoom))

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
          <IconButton label="Fit to width" size="sm" onPress={() => onZoom(null)}>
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
          {...sheets}
          className={`typst-pages ${sheets.className}`}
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
