import { indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import { getCM, vim } from '@replit/codemirror-vim'
import * as stylex from '@stylexjs/stylex'
import { useEffect, useEffectEvent, useRef } from 'react'
import { yCollab } from 'y-codemirror.next'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

import { typstSyntax } from '../lib/typst-syntax'
import { changeGutter, compareWith } from './change-gutter'
import { codeTheme } from './code-theme'
import { keyRepeat, watchKeyRepeat } from './key-repeat'
import { readOnlyText } from './read-only'
import { editorSetup } from '../lib/editor-setup'
import { sharedUndo, undoManagerFor } from '../lib/undo'

const styles = stylex.create({ root: { height: '100%', minHeight: 0, overflow: 'hidden' } })

export type Place = { line: number; column: number }

type Props = {
  /** The shared text; the editor is bound to it both ways. */
  text: Y.Text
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

const fromCursor = lineNumbers({
  formatNumber: (n, state) => {
    if (n > state.doc.lines) return String(n)
    return String(Math.abs(n - placeOf(state).line) || n)
  },
})

function watchVim(editor: EditorView, onMode: (mode: string) => void) {
  const cm = getCM(editor)
  watchKeyRepeat(editor)
  if (!cm) return
  onMode('normal')
  cm.on('vim-mode-change', ({ mode, subMode }: { mode: string; subMode?: string }) =>
    onMode(subMode === 'linewise' ? 'visual line' : subMode === 'blockwise' ? 'visual block' : mode),
  )
}

export function CodeEditor({ text, awareness, readOnly, vimKeys = false, relativeNumbers = false, language, compareTo, autoFocus = true, goTo, onEdit, onCursor, onVimMode }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const keys = useRef(new Compartment())
  const numbers = useRef(new Compartment())
  const comparison = useRef(new Compartment())
  const isRelative = useRef(relativeNumbers)

  const cursorMoved = useEffectEvent((place: Place) => onCursor?.(place))
  const edited = useEffectEvent(() => onEdit?.())
  const modeChanged = useEffectEvent((mode: string) => onVimMode?.(mode))
  const start = useEffectEvent((editor: EditorView) => {
    if (autoFocus) editor.focus()
  })
  const vimAtStart = useEffectEvent(() => (vimKeys ? vim() : []))
  const comparedAtStart = useEffectEvent(() => compareWith(compareTo ?? null))

  useEffect(() => {
    const editor = new EditorView({
      parent: parent.current!,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          // Before editorSetup, so vim's keys win over the default keymap.
          readOnly === undefined ? [] : readOnlyText(readOnly),
          keys.current.of(vimAtStart()),
          keyRepeat,
          sharedUndo(text),
          numbers.current.of(isRelative.current ? fromCursor : []),
          editorSetup,
          // After the line numbers and fold arrows, so it is right beside the text. There with
          // nothing to compare too, so the text doesn't move when Edit is pressed.
          changeGutter,
          comparison.current.of(comparedAtStart()),
          keymap.of([indentWithTab]),
          EditorView.lineWrapping,
          typstSyntax,
          codeTheme,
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
      }),
    })
    const onText = (event: Y.YTextEvent) => event.transaction.local && edited()
    text.observe(onText)
    view.current = editor
    start(editor)
    watchVim(editor, (mode) => modeChanged(mode))
    return () => {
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
    const line = editor.state.doc.line(Math.min(Math.max(1, goTo.line), editor.state.doc.lines))
    const at = Math.min(line.from + goTo.column - 1, line.to)
    editor.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
    editor.focus()
  }, [goTo])

  return <div ref={parent} {...stylex.props(styles.root)} />
}
