import { indentWithTab } from '@codemirror/commands'
import { type Diagnostic, setDiagnostics } from '@codemirror/lint'
import { Compartment, EditorState, type Extension, Text } from '@codemirror/state'
import { type Command, EditorView, keymap, lineNumbers, tooltips } from '@codemirror/view'
import { getCM, vim } from '@replit/codemirror-vim'
import * as stylex from '@stylexjs/stylex'
import { type Ref, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { yCollab } from 'y-codemirror.next'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

import { compareWith } from '../lib/changes'
import { typstFolding } from '../lib/typst-folding'
import { lineEndingInText, typstSyntax } from '../lib/typst-syntax'
import { changeGutter } from './change-gutter'
import { codeTheme } from './code-theme'
import { keyRepeat, watchKeyRepeat } from './key-repeat'
import { readOnlyText } from '../lib/read-only'
import { Jumps } from '../lib/jumps'
import type { SavedView } from '../lib/tabs'
import { readView, restoring, type TextId } from '../lib/view'
import { editorSetup } from '../lib/editor-setup'
import { cursorSteps, sharedUndo, undoManagerFor } from '../lib/undo'
import { definitionJumps } from '../lib/vim'

const styles = stylex.create({ root: { height: '100%', minHeight: 0, overflow: 'hidden' } })

export type Place = { line: number; column: number }
/** Something wrong with a stretch of the text. */
export type Mark = Place & { endLine: number; endColumn: number; severity: 'error' | 'warning'; message: string }

export type EditorHandle = {
  run: (command: Command) => void
  /** Puts Typst markup on a line of its own: the cursor's if that is blank, else a new one below it and any code around it. */
  insertLine: (line: string) => void
}

type Props = {
  handle?: Ref<EditorHandle>
  /** The shared text; the editor is bound to it both ways. */
  text: Y.Text
  path?: string
  /** How this was left, and where to save how it is left next. */
  saved?: { by: SavedView; id: TextId }
  /** Where vim's Ctrl+O goes. Leave out to keep it in this editor. */
  jumps?: Jumps
  /** Carries everyone's cursors. */
  awareness: Awareness
  /** Only to read. The words answer someone who tries to type. */
  readOnly?: string
  vimKeys?: boolean
  /** Line numbers count from the cursor, for vim's `5j`. */
  relativeNumbers?: boolean
  /** Language support for this file (completion, hover), if it has any. */
  language?: Extension
  /** Marks the lines that differ from this text; null until it is known. Leave out to mark nothing. */
  compareTo?: string | null
  autoFocus?: boolean
  /** Put the cursor here and scroll to it; a new object each time, even for the same place. */
  goTo?: Place | null
  /** Underlined, with their messages on hover. */
  marks?: Mark[]
  /** This person changed the text; not called for other people's edits. */
  onEdit?: () => void
  onCursor?: (place: Place) => void
  /** `normal`, `insert`, `visual`, … */
  onVimMode?: (mode: string) => void
}

const placeOf = (state: EditorState): Place => {
  const head = state.selection.main.head
  const line = state.doc.lineAt(head)
  return { line: line.number, column: head - line.from + 1 }
}

function offsetOf(doc: Text, { line, column }: Place) {
  const { from, to } = doc.line(Math.min(Math.max(1, line), doc.lines))
  return Math.min(from + column - 1, to)
}

function toDiagnostic(doc: Text, { severity, message, endLine, endColumn, ...start }: Mark): Diagnostic {
  let from = offsetOf(doc, start)
  let to = Math.max(from, offsetOf(doc, { line: endLine, column: endColumn }))
  if (from === to) {
    // Nothing to underline, as where something is missing: take the character beside it.
    const line = doc.lineAt(from)
    if (to < line.to) to++
    else if (from > line.from) from--
  }
  return { from, to, severity, message }
}

/** Popups stay between the editor's left and right edges, so they don't cover the panels beside it. */
const popupsInside: Extension = [
  tooltips({
    tooltipSpace: (view) => {
      const { left, right } = view.dom.getBoundingClientRect()
      return { left, right, top: 0, bottom: window.innerHeight }
    },
  }),
  // For `maxWidth` in the theme: popups are placed in the window, so a percentage would be of that.
  EditorView.updateListener.of(({ geometryChanged, view }) => {
    if (geometryChanged) view.dom.style.setProperty('--editor-width', `${view.dom.clientWidth}px`)
  }),
]

const fromCursor = lineNumbers({
  formatNumber: (n, state) => {
    if (n > state.doc.lines) return String(n)
    return String(Math.abs(n - placeOf(state).line) || n)
  },
})

/** Reports vim's mode. Call when vim keys are turned on or off. */
export function watchVim(editor: EditorView, onMode: (mode: string) => void) {
  const cm = getCM(editor)
  watchKeyRepeat(editor)
  if (!cm) return
  onMode('normal')
  cm.on('vim-mode-change', ({ mode, subMode }: { mode: string; subMode?: string }) =>
    onMode(subMode === 'linewise' ? 'visual line' : subMode === 'blockwise' ? 'visual block' : mode),
  )
}

/** Unless the person is typing in a field elsewhere, as when a file takes a while to open. */
function takeFocus(editor: EditorView) {
  if (!document.activeElement?.matches('input:not([type=checkbox]), textarea')) editor.focus()
}

export function CodeEditor({ handle, text, path = '', saved, jumps, awareness, readOnly, vimKeys = false, relativeNumbers = false, language, compareTo, autoFocus = true, goTo, marks, onEdit, onCursor, onVimMode }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const keys = useRef(new Compartment())
  const numbers = useRef(new Compartment())
  const comparison = useRef(new Compartment())
  const isRelative = useRef(relativeNumbers)

  useImperativeHandle(handle, () => ({
    run: (command) => {
      const editor = view.current
      if (!editor) return
      // First, as a command can put the focus somewhere else.
      editor.focus()
      command(editor)
    },
    insertLine: (added) => {
      const editor = view.current
      if (!editor) return
      const { doc, selection } = editor.state
      const line = lineEndingInText(doc, doc.lineAt(selection.main.head).number)
      const insert = line.text.trim() ? `\n${added}` : added
      editor.dispatch({ changes: { from: line.to, insert }, selection: { anchor: line.to + insert.length }, scrollIntoView: true })
      editor.focus()
    },
  }))

  const cursorMoved = useEffectEvent((place: Place) => onCursor?.(place))
  const edited = useEffectEvent(() => onEdit?.())
  const modeChanged = useEffectEvent((mode: string) => onVimMode?.(mode))
  const start = useEffectEvent((editor: EditorView) => {
    if (autoFocus) takeFocus(editor)
    cursorMoved(placeOf(editor.state))
  })
  const vimAtStart = useEffectEvent(() => (vimKeys ? vim() : []))
  const jumpsAtStart = useEffectEvent(() => ({ jumps: jumps ?? new Jumps(), path }))
  const comparedAtStart = useEffectEvent(() => compareWith(compareTo ?? null))

  const viewAtStart = useEffectEvent((state: EditorState) => saved && restoring(state, { id: saved.id, text }, saved.by.view()))
  // Before anything is drawn it isn't scrolled to where it starts.
  const isDrawn = useRef(false)
  const leave = useEffectEvent(() => {
    const id = saved?.id
    return id && saved.by.follow(() => (view.current && isDrawn.current ? readView(view.current, { id, text }) : null))
  })
  const by = saved?.by
  // Its cleanup comes while the editor is still on the page, and the other effects' may not.
  useLayoutEffect(() => leave(), [text, by])

  useEffect(() => {
    // Its length can differ from the string's: a Windows line ending counts as one.
    const doc = Text.of(text.toString().split(/\r\n?|\n/))
    const { jumps, path } = jumpsAtStart()
    const state = EditorState.create({
      doc,
      extensions: [
        // Before editorSetup, so vim's keys win over the default keymap.
        readOnly === undefined ? [] : readOnlyText(readOnly),
        keys.current.of(vimAtStart()),
        keyRepeat,
        jumps.extension,
        definitionJumps,
        sharedUndo(undoManagerFor(text)),
        cursorSteps(text),
        // Before the line numbers, so it is left of them. There with nothing to compare too,
        // so the text doesn't move when Edit is pressed.
        changeGutter,
        comparison.current.of(comparedAtStart()),
        numbers.current.of(isRelative.current ? fromCursor : []),
        editorSetup,
        keymap.of([indentWithTab]),
        EditorView.lineWrapping,
        typstSyntax,
        typstFolding,
        codeTheme,
        popupsInside,
        yCollab(text, awareness, { undoManager: undoManagerFor(text) }),
        language ?? [],
        EditorView.updateListener.of((update) => {
          if (!update.selectionSet && !update.docChanged) return
          const place = placeOf(update.state)
          cursorMoved(place)
          // Line numbers redraw only when their settings change.
          if (isRelative.current && place.line !== placeOf(update.startState).line) {
            queueMicrotask(() => {
              if (view.current === editor) editor.dispatch({ effects: numbers.current.reconfigure([fromCursor]) })
            })
          }
        }),
      ],
    })
    const jumpedTo = jumps.startIn(path, doc.length)
    const { scrollTo, ...spec } =
      jumpedTo === undefined ? (viewAtStart(state) ?? {}) : { selection: { anchor: jumpedTo }, scrollTo: EditorView.scrollIntoView(jumpedTo, { y: 'center' }) }
    const editor = new EditorView({ parent: parent.current!, state: state.update(spec).state, scrollTo })
    isDrawn.current = false
    const drawing = requestAnimationFrame(() => requestAnimationFrame(() => (isDrawn.current = view.current === editor)))
    const onText = (event: Y.YTextEvent) => event.transaction.local && edited()
    text.observe(onText)
    view.current = editor
    jumps.follow(editor, path)
    start(editor)
    watchVim(editor, (mode) => modeChanged(mode))
    return () => {
      cancelAnimationFrame(drawing)
      view.current = null
      text.unobserve(onText)
      editor.destroy()
    }
  }, [text, awareness, readOnly, language])

  useEffect(() => {
    const editor = view.current
    if (!editor || !!getCM(editor) === vimKeys) return
    editor.dispatch({ effects: keys.current.reconfigure(vimKeys ? vim() : []) })
    watchVim(editor, (mode) => modeChanged(mode))
  }, [vimKeys])

  useEffect(() => {
    if (isRelative.current === relativeNumbers) return
    isRelative.current = relativeNumbers
    view.current?.dispatch({ effects: numbers.current.reconfigure(relativeNumbers ? fromCursor : []) })
  }, [relativeNumbers])

  useEffect(() => {
    view.current?.dispatch({ effects: comparison.current.reconfigure(compareWith(compareTo ?? null)) })
  }, [compareTo])

  useEffect(() => {
    const editor = view.current
    if (!editor || !goTo) return
    const at = offsetOf(editor.state.doc, goTo)
    editor.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }), userEvent: 'select' })
    takeFocus(editor)
  }, [goTo])

  // Also for each new editor, so the same dependencies as the one that makes it.
  useEffect(() => {
    const editor = view.current
    if (!editor || !marks) return
    editor.dispatch(setDiagnostics(editor.state, marks.map((mark) => toDiagnostic(editor.state.doc, mark))))
  }, [marks, text, awareness, readOnly, language])

  return <div ref={parent} {...stylex.props(styles.root)} />
}
