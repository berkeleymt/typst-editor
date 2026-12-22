/**
 * What shows while you fill in a call: the function's parameters. The library
 * only closes it when the cursor leaves the call, so this also closes it on
 * Escape and when the focus leaves both the text and the popup.
 */
import { signatureHelp } from '@codemirror/lsp-client'
import { Compartment, type Extension } from '@codemirror/state'
import { type EditorView, ViewPlugin } from '@codemirror/view'

const help = new Compartment()

/** The library can't be told to close it. Taking it out also drops an answer still on its way. */
function close(view: EditorView) {
  view.dispatch({ effects: help.reconfigure([]) })
  view.dispatch({ effects: help.reconfigure(signatureHelp()) })
}

const popupAt = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('.cm-lsp-signature-tooltip') : null

const closing = ViewPlugin.define((view) => {
  const listeners = new AbortController()
  // Capturing, so before vim's keys. Escape still does what else it does.
  const options = { capture: true, signal: listeners.signal }

  view.dom.addEventListener(
    'mousedown',
    ({ target }) => {
      // Lets it take the focus, so its text can be selected.
      const popup = popupAt(target)
      if (popup) popup.tabIndex = -1
    },
    options,
  )
  view.dom.addEventListener(
    'focusout',
    ({ relatedTarget }) => {
      if (popupAt(relatedTarget) || view.contentDOM.contains(relatedTarget as Node | null)) return
      // The focus can also go because an update removed what had it, and updates don't nest.
      queueMicrotask(() => {
        if (!listeners.signal.aborted) close(view)
      })
    },
    options,
  )
  view.dom.addEventListener(
    'keydown',
    ({ key, target }) => {
      if (key !== 'Escape') return
      if (popupAt(target)) view.focus()
      close(view)
    },
    options,
  )
  return { destroy: () => listeners.abort() }
})

export const signatures = (): Extension => [help.of(signatureHelp()), closing]
