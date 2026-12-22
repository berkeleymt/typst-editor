/**
 * What shows while you fill in a call: the function's parameters. The library
 * only closes it when the cursor leaves the call, so this also closes it on
 * Escape and when the editor loses the focus.
 */
import { signatureHelp } from '@codemirror/lsp-client'
import { Compartment, type Extension, Prec } from '@codemirror/state'
import { EditorView, ViewPlugin } from '@codemirror/view'

const POPUP = '.cm-lsp-signature-tooltip'

const help = new Compartment()

/** The library can't be told to close it. Taking it out also drops an answer still on its way. */
function close(view: EditorView) {
  view.dispatch({ effects: help.reconfigure([]) })
  view.dispatch({ effects: help.reconfigure(signatureHelp()) })
}

/** Scrolling the popup keeps the focus, and so the popup. */
const keepFocus = ViewPlugin.define((view) => {
  const onMouseDown = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest(POPUP)) event.preventDefault()
  }
  view.dom.addEventListener('mousedown', onMouseDown)
  return { destroy: () => view.dom.removeEventListener('mousedown', onMouseDown) }
})

export const signatures = (): Extension => [
  help.of(signatureHelp()),
  keepFocus,
  EditorView.updateListener.of(({ focusChanged, view }) => {
    if (focusChanged && !view.hasFocus) close(view)
  }),
  // Before vim's keys. Escape still does what else it does.
  Prec.highest(
    EditorView.domEventHandlers({
      keydown: (event, view) => {
        if (event.key === 'Escape' && view.dom.querySelector(POPUP)) close(view)
        return false
      },
    }),
  ),
]
