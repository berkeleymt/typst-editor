import { Compartment, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

const isMac = /Mac/.test(navigator.platform)
const typing = new Compartment()

// Holding a key where text can be typed opens the accent popup on a Mac instead
// of repeating the key. With `editable` off the text still has the keyboard, but
// isn't a place to type.
const forMode = (mode: string) => EditorView.editable.of(mode === 'insert' || mode === 'replace')

/** Lets held keys repeat on a Mac while vim isn't inserting text, as told by `setVimMode`. */
export const keyRepeat: Extension = [
  typing.of([]),
  // Always there, since the text would lose the keyboard if this went away before it became editable.
  EditorView.contentAttributes.of({ tabindex: '0' }),
]

/** `mode` is null when vim keys are off. */
export function setVimMode(view: EditorView, mode: string | null) {
  if (!isMac) return
  // Vim says so in the middle of handling a key.
  queueMicrotask(() => {
    if (view.dom.isConnected) view.dispatch({ effects: typing.reconfigure(forMode(mode ?? 'insert')) })
  })
}
