import { indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { vim } from '@replit/codemirror-vim'
import { basicSetup } from 'codemirror'
import { useEffect, useRef } from 'react'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '14px', backgroundColor: 'var(--background)', color: 'var(--foreground)' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.6' },
  '.cm-gutters': { backgroundColor: 'var(--background)', color: 'var(--muted-foreground)', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--accent)' },
  '.cm-content': { caretColor: 'var(--foreground)' },
  '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused': { outline: 'none' },
})

type Props = {
  /** The shared text; the editor is bound to it both ways. */
  text: Y.Text
  /** Carries everyone's cursors. */
  awareness: Awareness
  readOnly: boolean
  vimMode: boolean
  /** Language support for this file (completion, hover), if it has any. */
  language?: Extension
  /** Put the cursor here and scroll to it; a new object each time, even for the same place. */
  goTo?: { line: number; column: number } | null
  /** Hands out a way to read the cursor's place, while the editor exists. */
  onCursorReader?: (read: (() => { line: number; column: number }) | null) => void
}

export function Editor({ text, awareness, readOnly, vimMode, language, goTo, onCursorReader }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const vimCompartment = useRef(new Compartment())
  const initialVim = useRef(vimMode)

  useEffect(() => {
    // Undo only your own edits, not other people's.
    const undoManager = new Y.UndoManager(text)
    const editor = new EditorView({
      parent: parent.current!,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          // Before basicSetup, so vim's keys win over the default keymap.
          vimCompartment.current.of(initialVim.current ? vim() : []),
          keymap.of(yUndoManagerKeymap),
          basicSetup,
          keymap.of([indentWithTab]),
          EditorView.lineWrapping,
          EditorState.readOnly.of(readOnly),
          theme,
          yCollab(text, awareness, { undoManager }),
          language ?? [],
        ],
      }),
    })
    view.current = editor
    editor.focus()
    onCursorReader?.(() => {
      const head = editor.state.selection.main.head
      const line = editor.state.doc.lineAt(head)
      return { line: line.number, column: head - line.from + 1 }
    })
    return () => {
      onCursorReader?.(null)
      view.current = null
      editor.destroy()
      undoManager.destroy()
    }
  }, [text, awareness, readOnly, language, onCursorReader])

  useEffect(() => {
    view.current?.dispatch({ effects: vimCompartment.current.reconfigure(vimMode ? vim() : []) })
  }, [vimMode])

  useEffect(() => {
    const editor = view.current
    if (!editor || !goTo) return
    const line = editor.state.doc.line(Math.min(Math.max(goTo.line, 1), editor.state.doc.lines))
    const anchor = Math.min(line.from + goTo.column - 1, line.to)
    editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    editor.focus()
  }, [goTo])

  return <div ref={parent} className="h-full overflow-hidden" />
}
