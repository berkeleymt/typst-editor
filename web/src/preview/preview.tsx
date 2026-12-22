import { createTypstRenderer, type TypstRenderer } from '@myriaddreamin/typst.ts/renderer'
import rendererWasm from '@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url'
import { useEffect, useMemo, useRef, useState } from 'react'
import type * as Y from 'yjs'

import type { FileEntry, PagePlace } from '@/lib/api'

import type { Diagnostic, FromWorker, ToWorker } from './protocol'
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
  style.textContent =
    ':host > svg { display: block; max-width: 100%; height: auto; background: white; box-shadow: 0 0 0 1px rgb(0 0 0 / 11%); }'
  return style
}

const shadowOf = (host: HTMLElement) => host.shadowRoot ?? host.attachShadow({ mode: 'open' })

type Props = {
  /** Where the files are read from: a session's or a commit's. */
  filesUrl: string
  files: FileEntry[]
  /** The file to compile. */
  main: string
  /** The open file's live text, when it is being edited. */
  live: { path: string; text: Y.Text } | null
  /** A spot on a page was clicked. */
  onClickPage?: (place: PagePlace) => void
  /** Scroll to this spot and mark it; a new object each time. */
  reveal?: PagePlace | null
}

/** How long one compile may take before the worker is taken to be stuck; as long as the server gives a PDF. */
const COMPILE_LIMIT_MS = 30_000

type Status = { state: 'starting' } | { state: 'ok'; ms: number } | { state: 'failed'; message: string }

export function Preview({ filesUrl, files, main, live, onClickPage, reveal }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const worker = useRef<Worker>(null)
  const latest = useRef(0)
  // The first compile of the file being previewed; pages from before it are another file's.
  const first = useRef(0)
  // The renderer can only draw one document at a time; newer pages wait their turn.
  const drawing = useRef<Promise<unknown>>(Promise.resolve())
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
    const stop = (message: string) => {
      window.clearTimeout(timer)
      created.terminate()
      worker.current = null
      stopped.current = true
      setReady(false)
      setStatus({ state: 'failed', message })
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
        // On an error keep showing the last good pages.
        const { id, vector } = data
        if (!vector) return
        drawing.current = drawing.current
          .then(async () => {
            const renderer = await getRenderer()
            // Skip pages that a newer compile has already replaced.
            if (id !== latest.current || !container.current) return
            const svg = await renderer.renderSvg({ artifactContent: vector, format: 'vector' })
            if (container.current && id >= first.current) shadowOf(container.current).replaceChildren(pageStyle(), sanitizedPages(svg))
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

  useEffect(() => {
    first.current = latest.current + 1
    if (container.current) shadowOf(container.current).replaceChildren()
  }, [filesUrl, main])

  // Compiles once after everything that changed together has been sent: a new
  // worker must not compile the saved text before it has the live text.
  const mainPath = useRef(main)
  const scheduled = useRef(false)
  const compile = useRef(() => {
    if (scheduled.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      if (stopped.current) return revive.current()
      worker.current?.postMessage({ type: 'compile', id: ++latest.current, main: mainPath.current } satisfies ToWorker)
    })
  })
  useEffect(() => {
    mainPath.current = main
  }, [main])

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
  }, [ready, filesUrl, saved, main])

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
  const warnings = diagnostics.length - errors
  const count = (n: number, what: string) => `${n} ${what}${n > 1 ? 's' : ''}`

  return (
    <div className="flex h-full min-h-0 flex-col bg-muted">
      <div className="flex h-9 shrink-0 items-center justify-between border-b bg-background px-3 text-xs text-muted-foreground">
        <span className="truncate">Preview of {main}</span>
        <span>
          {status.state === 'starting' && 'Starting Typst…'}
          {status.state === 'failed' && <span className="text-destructive">Preview failed: {status.message}</span>}
          {status.state === 'ok' &&
            (errors > 0 ? count(errors, 'error') : warnings > 0 ? count(warnings, 'warning') : `${Math.round(status.ms)} ms`)}
        </span>
      </div>
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto p-4">
        <div
          ref={container}
          onPointerDown={(event) => (pressed.current = { x: event.clientX, y: event.clientY })}
          onClick={onClick}
          className="typst-pages mx-auto w-fit max-w-full"
        />
        <div
          ref={marker}
          aria-hidden
          className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-blue-500/70 opacity-0 ring-4 ring-blue-500/30"
        />
      </div>
      {diagnostics.length > 0 && (
        <ul className="max-h-40 shrink-0 overflow-auto border-t bg-background p-2 font-mono text-xs">
          {diagnostics.map((d, i) => (
            <li key={i} className={d.severity === 'error' ? 'text-destructive' : 'text-amber-600 dark:text-amber-400'}>
              {d.path}:{d.line}:{d.column}: {d.message}
              {d.trace.map((t, j) => (
                <div key={j} className="pl-4 text-muted-foreground">
                  from {t.path}:{t.line}:{t.column} ({t.message})
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
