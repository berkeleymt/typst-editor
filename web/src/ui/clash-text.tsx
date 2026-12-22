import { history, historyKeymap } from '@codemirror/commands'
import { presentableDiff } from '@codemirror/merge'
import { Compartment, EditorState } from '@codemirror/state'
import { Decoration, EditorView, keymap } from '@codemirror/view'
import { useEffect, useEffectEvent, useRef } from 'react'

import { defaultKeys } from '../lib/editor-setup'
import { typstSyntax } from '../lib/typst-syntax'
import { codeTheme } from './code-theme'
import { color, text } from './tokens.stylex'

const look = EditorView.theme({
  '&': { height: 'auto', fontSize: text.body },
  '.cm-content': { paddingBlock: '6px' },
  '.cm-line': { paddingInline: '12px' },
  '.cm-changed': { backgroundColor: color.warnSoft, borderRadius: '2px' },
})

const changed = Decoration.mark({ class: 'cm-changed' })

type Props = {
  label: string
  /** What it starts with; later changes to it are ignored. */
  initial: string
  /** Words that differ from this text are marked. */
  against?: string
  /** Without it the text can only be read. */
  onChange?: (text: string) => void
}

/** A few lines of code, as tall as they are. */
export function ClashText({ label, initial, against, onChange }: Props) {
  const parent = useRef<HTMLDivElement>(null)
  const editor = useRef<{ view: EditorView; marks: Compartment } | null>(null)
  const start = useRef({ label, initial, isReadOnly: !onChange })
  const changedText = useEffectEvent((text: string) => onChange?.(text))

  const mark = useEffectEvent(() => {
    // Not in the middle of an update.
    queueMicrotask(() => {
      if (!editor.current?.view.dom.isConnected) return
      const { view, marks } = editor.current
      const found = against ? presentableDiff(against, view.state.doc.toString()).filter((c) => c.toB > c.fromB) : []
      const words = Decoration.set(found.map((c) => changed.range(c.fromB, c.toB)))
      view.dispatch({ effects: marks.reconfigure(EditorView.decorations.of(words)) })
    })
  })

  useEffect(() => {
    const { label, initial, isReadOnly } = start.current
    const marks = new Compartment()
    const view = new EditorView({
      parent: parent.current!,
      doc: initial,
      extensions: [
        isReadOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [history(), keymap.of([...defaultKeys, ...historyKeymap])],
        EditorView.contentAttributes.of({ 'aria-label': label }),
        EditorView.lineWrapping,
        typstSyntax,
        // First, since the earlier theme wins.
        look,
        codeTheme,
        marks.of([]),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return
          // Kept for when this is shown again.
          start.current.initial = u.state.doc.toString()
          changedText(start.current.initial)
          mark()
        }),
      ],
    })
    editor.current = { view, marks }
    return () => view.destroy()
  }, [])

  useEffect(() => mark(), [against])

  return <div ref={parent} />
}
