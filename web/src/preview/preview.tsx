import { createTypstRenderer, type TypstRenderer } from '@myriaddreamin/typst.ts/renderer'
import rendererWasm from '@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url'
import { useEffect, useRef, useState } from 'react'
import type * as Y from 'yjs'

import type { FileEntry } from '@/lib/api'

import type { Diagnostic, FromWorker, ToWorker } from './protocol'

let rendererPromise: Promise<TypstRenderer> | undefined
function getRenderer() {
  rendererPromise ??= (async () => {
    const renderer = createTypstRenderer()
    await renderer.init({ getModule: () => rendererWasm })
    return renderer
  })()
  return rendererPromise
}

type Props = {
  workspace: string
  session: string
  files: FileEntry[]
  /** The file to compile. */
  main: string
  /** The open file's live text, when it is being edited. */
  live: { path: string; text: Y.Text } | null
}

type Status = { state: 'starting' } | { state: 'ok'; ms: number } | { state: 'failed'; message: string }

export function Preview({ workspace, session, files, main, live }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const worker = useRef<Worker>(null)
  const latest = useRef(0)
  // The renderer can only draw one document at a time; newer pages wait their turn.
  const drawing = useRef<Promise<unknown>>(Promise.resolve())
  const [ready, setReady] = useState(false)
  const [status, setStatus] = useState<Status>({ state: 'starting' })
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([])

  useEffect(() => {
    const created = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    worker.current = created
    const send = (message: ToWorker) => created.postMessage(message)
    created.onmessage = async ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'ready') setReady(true)
      else if (data.type === 'failed') setStatus({ state: 'failed', message: data.message })
      else if (data.id === latest.current) {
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
            if (container.current) container.current.innerHTML = svg
          })
          .catch((e) => setStatus({ state: 'failed', message: e instanceof Error ? e.message : String(e) }))
      }
    }
    send({ type: 'init', workspace, session })
    return () => {
      created.terminate()
      worker.current = null
      setReady(false)
    }
  }, [workspace, session])

  const compile = useRef(() => {})
  useEffect(() => {
    compile.current = () => worker.current?.postMessage({ type: 'compile', id: ++latest.current, main } satisfies ToWorker)
  }, [main])

  // Saved files changed (an autosave, an upload, someone else's edit to another file).
  useEffect(() => {
    if (!ready) return
    worker.current?.postMessage({ type: 'tree', files: files.map(({ path, blob }) => ({ path, blob })) } satisfies ToWorker)
    compile.current()
  }, [ready, files, main])

  // The open file: recompile on every edit, ahead of the autosave.
  useEffect(() => {
    if (!ready || !live) return
    const { path, text } = live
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

  const errors = diagnostics.filter((d) => d.severity === 'error')

  return (
    <div className="flex h-full min-h-0 flex-col bg-muted">
      <div className="flex h-9 shrink-0 items-center justify-between border-b bg-background px-3 text-xs text-muted-foreground">
        <span className="truncate">Preview of {main}</span>
        <span>
          {status.state === 'starting' && 'Starting Typst…'}
          {status.state === 'failed' && <span className="text-destructive">Preview failed: {status.message}</span>}
          {status.state === 'ok' && (errors.length > 0 ? `${errors.length} error${errors.length > 1 ? 's' : ''}` : `${Math.round(status.ms)} ms`)}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div ref={container} className="typst-pages mx-auto w-fit max-w-full" />
      </div>
      {diagnostics.length > 0 && (
        <ul className="max-h-40 shrink-0 overflow-auto border-t bg-background p-2 font-mono text-xs">
          {diagnostics.map((d, i) => (
            <li key={i} className={d.severity === 'error' ? 'text-destructive' : 'text-amber-600 dark:text-amber-400'}>
              {d.path}:{d.line}:{d.column}: {d.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
