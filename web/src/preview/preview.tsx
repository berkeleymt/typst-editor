import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Dialog, DialogTrigger } from 'react-aria-components'
import type * as Y from 'yjs'

import type { FileEntry, PagePlace } from '@/lib/api'

import { Button, IconButton } from '../ui/button'
import { Spinner } from '../ui/feedback'
import { CircleAlert, ZoomIn, ZoomOut } from '../ui/icons'
import { Floating, Menu } from '../ui/menu'
import { PaneHeader } from '../ui/pane'
import { ProblemList } from '../ui/problem-list'
import { cls } from '../ui/styles'
import { color, motion, radius, text } from '../ui/tokens.stylex'

import { type Problem, toProblem } from './problems'
import type { Diagnostic, FromWorker, Pages, ToWorker } from './protocol'
import { linkedPlace, sanitizedPages } from './sanitize'
import { previewStarting } from './starting'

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

  /* What is under the mouse, which a click opens in the source. The page is white in both themes. */
  .typst-text, .tsel { cursor: pointer; }
  .typst-text:hover .tsel { background: rgb(0 0 0 / 8%); }
  .pseudo-link:hover { fill: rgb(0 0 0 / 8%); }
`

/**
 * The pages on screen. Typst's pages carry styles for any `svg` (like
 * `fill: none`), so they are drawn in a shadow root where those can't reach
 * the rest of the app.
 */
class Sheets {
  /** The glyphs and clips every page points at. */
  private shared = document.createElement('div')
  private sheets = new Map<string, HTMLElement>()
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
      if (this.sheets.has(key)) continue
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
  /** The mouse moved over the pages, so a click may follow. */
  onEnterPages?: () => void
  /** Scroll to this spot and mark it; a new object each time. */
  reveal?: PagePlace | null
  /** Called with everything wrong with the document after each compile, and with nothing once the preview is gone. */
  onProblems?: (problems: Problem[]) => void
  /** The file open beside the preview. */
  open?: string
  /** An error was chosen from those listed when there are no pages. */
  onOpenProblem: (problem: Problem) => void
  /** Whether the files can still change, unlike an old version's. */
  canFix?: boolean
  /** Whether the preview has the window to itself. It has a zoom of its own then. */
  isAlone?: boolean
  /** Buttons at the end of the header. */
  actions?: ReactNode
}

/** How long one compile may take before the worker is taken to be stuck; as long as the server gives a PDF. */
const COMPILE_LIMIT_MS = 30_000
/** How long after the last change a new worker is started to replace a bloated one. */
const REPLACE_AFTER_MS = 1000
/** How long the pages may be behind the text before the preview says so: half-typed code often fails for a moment. */
const OUTDATED_AFTER_MS = 600

const startWorker = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })

const ZOOM_STEP = 1.2
const MIN_ZOOM = 0.25
const MAX_ZOOM = 6
/** Pixels per point at 100%, the size on paper: CSS has 96 pixels in an inch, and Typst 72 points. */
const ACTUAL_SIZE = 96 / 72
const ZOOM_PERCENTS = [50, 75, 100, 125, 150, 200]

/** How many errors the preview lists. A broken table can have thousands, and the list is drawn again as people type. */
const MOST_LISTED = 50

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  scroller: { position: 'relative', flexGrow: 1, minHeight: 0, overflow: 'auto', padding: 16, backgroundColor: color.window },
  pages: { transitionProperty: 'opacity', transitionDuration: motion.move },
  zoomed: (zoom: number) => ({ width: 'max-content', minWidth: '100%', '--point': `${zoom}px` }),
  // Wide enough for three digits, so that the buttons beside it stay put.
  percent: { minWidth: '4ch', textAlign: 'center', fontVariantNumeric: 'tabular-nums' },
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
  outdated: { opacity: 0.5 },
  popup: { width: 420, maxWidth: '90vw', maxHeight: 320, overflow: 'auto', outline: 'none' },
  bad: { color: color.bad },
  errors: { display: 'flex', flexDirection: 'column', gap: 4, padding: 8 },
  insteadOfPages: { position: 'absolute', insetInline: 0, top: 0 },
  errorsTitle: { paddingInline: 8, paddingBlock: 6, fontWeight: 550 },
  more: { paddingInline: 8, color: color.ink3, fontSize: text.small },
})

type Status = { state: 'starting' } | { state: 'ok'; ms: number } | { state: 'failed'; message: string }

function Errors({ title, errors, file, onOpen }: { title: string; errors: Problem[]; file?: string; onOpen: (problem: Problem) => void }) {
  return (
    <div {...stylex.props(styles.errors)}>
      <p {...stylex.props(styles.errorsTitle)}>{title}</p>
      <ProblemList label="Errors" problems={errors.slice(0, MOST_LISTED)} file={file} onOpen={onOpen} />
      {errors.length > MOST_LISTED && <p {...stylex.props(styles.more)}>And {errors.length - MOST_LISTED} more.</p>}
    </div>
  )
}

export function Preview({ filesUrl, files, version, main, live, onClickPage, onEnterPages, reveal, onProblems, open, onOpenProblem, canFix = true, isAlone = false, actions }: Props) {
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
  const [pagesShown, setPagesShown] = useState<'none' | 'current' | 'stale'>('none')
  const isStale = pagesShown === 'stale'
  const [isOutdated, setIsOutdated] = useState(false)
  if (isOutdated && !isStale) setIsOutdated(false)
  useEffect(() => {
    if (!isStale) return
    const timer = window.setTimeout(() => setIsOutdated(true), OUTDATED_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [isStale])
  const isStarting = status.state === 'starting'
  useEffect(() => (isStarting ? previewStarting() : undefined), [isStarting])

  useEffect(() => {
    sheets.current ??= new Sheets(container.current!)
    let created = startWorker()
    let compiling = latest.current
    let timer: number | undefined
    // Without new pages the last good ones stay, but only those of the same document.
    const keepLast = () => {
      const isSame = shown.current >= first.current
      if (!isSame) sheets.current?.clear()
      setPagesShown(isSame ? 'stale' : 'none')
    }
    // A new worker for the same document, which takes over once it has compiled it.
    let next: Worker | undefined
    let nextTimer: number | undefined
    const dropNext = () => {
      window.clearTimeout(nextTimer)
      next?.terminate()
      next = undefined
    }
    const startNext = () => {
      const starting = (next = startWorker())
      const send = (message: ToWorker) => starting.postMessage(message)
      const sendTree = () => send({ type: 'tree', filesUrl: source.current.filesUrl, files: source.current.files.map(({ path, blob }) => ({ path, blob })) })
      starting.onerror = dropNext
      starting.onmessage = (event: MessageEvent<FromWorker>) => {
        const { data } = event
        if (data.type === 'ready') {
          const { main, live } = source.current
          sendTree()
          if (live) send({ type: 'text', path: live.path, text: live.text.toString() })
          send({ type: 'compile', id: latest.current, main })
        } else if (data.type === 'failed') {
          dropNext()
        } else if (data.type === 'compiled') {
          // Something changed meanwhile, or couldn't be read again: the current one knows better.
          if (data.id !== latest.current || !data.pages) return dropNext()
          next = undefined
          created.terminate()
          created = starting
          listen()
          // An autosave since then came without a compile.
          sendTree()
          receive(event)
        }
      }
      send({ type: 'init' })
    }
    const stop = (message: string) => {
      window.clearTimeout(timer)
      dropNext()
      created.terminate()
      worker.current = null
      stopped.current = true
      setReady(false)
      setStatus({ state: 'failed', message })
      keepLast()
      // What stopped it has been changed since.
      if (latest.current > compiling) revive.current()
    }
    const receive = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'ready') return setReady(true)
      if (data.type === 'failed') return stop(data.message)
      dropNext()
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
      if (data.pages) {
        // The worker counts on these being known here, even if newer ones are on their way.
        sheets.current?.show(data.pages)
        shown.current = data.id
        setPagesShown('current')
      } else if (current) {
        keepLast()
      }
      if (data.bloated) nextTimer = window.setTimeout(startNext, REPLACE_AFTER_MS)
    }
    const listen = () => {
      worker.current = created
      created.onerror = (event) => stop(event.message || "the compiler didn't load")
      created.onmessage = receive
    }
    listen()
    created.postMessage({ type: 'init' } satisfies ToWorker)
    return () => {
      window.clearTimeout(timer)
      dropNext()
      created.terminate()
      worker.current = null
      setReady(false)
    }
  }, [run])

  // Compiles once after everything that changed together has been sent: a new
  // worker must not compile the saved text before it has the live text.
  const source = useRef({ filesUrl, files, main, version, live })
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
    source.current = { filesUrl, files, main, version, live }
  }, [filesUrl, files, main, version, live])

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
  const [zooms, setZooms] = useState<{ beside: number | null; alone: number | null }>({ beside: null, alone: null })
  const place = isAlone ? 'alone' : 'beside'
  const zoom = zooms[place]
  const setZoom = (next: number | null) => setZooms((old) => ({ ...old, [place]: next }))
  /** How big the pages are on screen, chosen or fitted; null until there are some. */
  const [percent, setPercent] = useState<number | null>(null)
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
      if (scale) {
        spot = null
        setPercent(Math.round((scale / ACTUAL_SIZE) * 100))
      }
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

  const failure = status.state === 'failed' ? status.message : null
  const problems = useMemo(() => {
    const found = diagnostics.map(toProblem)
    if (failure !== null) found.unshift({ severity: 'error', message: `The preview failed: ${failure}` })
    return found
  }, [diagnostics, failure])
  useEffect(() => onProblems?.(problems), [onProblems, problems])
  useEffect(() => () => onProblems?.([]), [onProblems])
  const errors = problems.filter((p) => p.severity === 'error')
  const count = `${errors.length} ${errors.length === 1 ? 'error' : 'errors'}`

  const pages = stylex.props(styles.pages, zoom !== null && styles.zoomed(zoom), isOutdated && styles.outdated)

  return (
    <div {...stylex.props(styles.root)}>
      <PaneHeader flush tinted title={main}>
        {isOutdated && (
          <DialogTrigger>
            <Button variant="ghost" size="sm">
              <CircleAlert size={13} {...stylex.props(styles.bad)} />
              Out of date
            </Button>
            <Floating placement="bottom end">
              <Dialog aria-label="Why the preview is out of date" className={cls(styles.popup)}>
                {({ close }) => (
                  <Errors
                    title={`Fix ${count} to update the preview`}
                    errors={errors}
                    file={open}
                    onOpen={(problem) => {
                      close()
                      onOpenProblem(problem)
                    }}
                  />
                )}
              </Dialog>
            </Floating>
          </DialogTrigger>
        )}
        {isStarting && (
          <span role="status" {...stylex.props(styles.note)}>
            <Spinner size={11} />
            Starting…
          </span>
        )}
        <IconButton label="Zoom out" size="sm" onPress={() => zoomBy(1 / ZOOM_STEP)}>
          <ZoomOut size={15} />
        </IconButton>
        {percent !== null && (
          <Menu
            label="Zoom"
            align="end"
            entries={[
              { label: 'Fit to width', checked: zoom === null, run: () => setZoom(null) },
              'separator',
              ...ZOOM_PERCENTS.map((choice) => ({ label: `${choice}%`, checked: zoom !== null && percent === choice, run: () => setZoom((choice / 100) * ACTUAL_SIZE) })),
            ]}
          >
            <Button variant="ghost" size="sm" aria-label={`Zoom: ${percent}%`}>
              <span {...stylex.props(styles.percent)}>{percent}%</span>
            </Button>
          </Menu>
        )}
        <IconButton label="Zoom in" size="sm" onPress={() => zoomBy(ZOOM_STEP)}>
          <ZoomIn size={15} />
        </IconButton>
        {actions}
      </PaneHeader>
      <div ref={scroller} {...stylex.props(styles.scroller)}>
        <div
          ref={container}
          onPointerEnter={onEnterPages}
          onPointerDown={(event) => (pressed.current = { x: event.clientX, y: event.clientY })}
          onClick={onClick}
          {...pages}
          className={`typst-pages ${pages.className}`}
        />
        <div ref={marker} aria-hidden {...stylex.props(styles.marker)} />
        {pagesShown === 'none' && errors.length > 0 && (
          <div {...stylex.props(styles.insteadOfPages)}>
            <Errors title={canFix ? `Fix ${count} to see the preview` : `${count} in this version`} errors={errors} file={open} onOpen={onOpenProblem} />
          </div>
        )}
      </div>
    </div>
  )
}
