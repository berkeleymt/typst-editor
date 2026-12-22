import { indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState } from '@codemirror/state'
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
}

export function Editor({ text, awareness, readOnly, vimMode }: Props) {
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
        ],
      }),
    })
    view.current = editor
    editor.focus()
    return () => {
      editor.destroy()
      undoManager.destroy()
    }
  }, [text, awareness, readOnly])

  useEffect(() => {
    view.current?.dispatch({ effects: vimCompartment.current.reconfigure(vimMode ? vim() : []) })
  }, [vimMode])

  return <div ref={parent} className="h-full overflow-hidden" />
}
