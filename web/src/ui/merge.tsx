import { unifiedMergeView } from '@codemirror/merge'
import { EditorState } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import * as stylex from '@stylexjs/stylex'
import { useEffect, useRef } from 'react'

import { typstSyntax } from '../lib/typst-syntax'
import { codeTheme } from './code-theme'
import { color, font, text } from './tokens.stylex'

const mergeLook = EditorView.theme({
  '.cm-content': { paddingBlock: '10px' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-deletedChunk': { backgroundColor: color.badSoft, paddingInline: '6px 20px' },
  '&.cm-merge-b .cm-changedLine': { backgroundColor: color.okSoft },
  '.cm-deletedChunk .cm-deletedText': { background: color.badSoft, borderRadius: '2px' },
  '&.cm-merge-b .cm-changedText': { background: color.okSoft, borderRadius: '2px' },
  '.cm-deletedLineGutter': { background: color.bad },
  '&.cm-merge-b .cm-changedLineGutter': { background: color.ok },
  '.cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '.cm-collapsedLines': {
    padding: '5px 14px',
    background: color.hover,
    color: color.ink3,
    fontFamily: font.ui,
    fontSize: text.small,
  },
  '.cm-collapsedLines:hover': { color: color.ink },
  '.cm-collapsedLines:before, .cm-collapsedLines:after': { content: 'none' },
})

const styles = stylex.create({
  root: { height: '100%', minHeight: 0, overflow: 'auto' },
})

/** What changed from `before` to `after`, in one column: removed lines above the ones that replaced them. */
export function Merge({ before, after }: { before: string; after: string }) {
  const parent = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const view = new EditorView({
      parent: parent.current!,
      doc: after,
      extensions: [
        lineNumbers(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        typstSyntax,
        codeTheme,
        mergeLook,
        unifiedMergeView({ original: before, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 4 } }),
      ],
    })
    return () => view.destroy()
  }, [before, after])

  return <div ref={parent} {...stylex.props(styles.root)} />
}
