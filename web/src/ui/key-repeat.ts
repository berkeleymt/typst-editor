import { Compartment, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { getCM } from '@replit/codemirror-vim'

// An iPad says it is a Mac, but needs a place to type to bring up its keyboard.
const isMac = /Mac/.test(navigator.platform) && navigator.maxTouchPoints === 0

// Holding a key where text can be typed opens the accent popup on a Mac instead
// of repeating the key. With `editable` off the text still has the keyboard, but
// isn't a place to type.
const place = new Compartment()
const canType = EditorView.editable.of(true)
const cannotType = EditorView.editable.of(false)

function setCanType(view: EditorView, can: boolean) {
  const next = can ? canType : cannotType
  if (place.get(view.state) !== next) view.dispatch({ effects: place.reconfigure(next) })
}

/** Lets held keys repeat on a Mac while vim takes keys as commands. */
export const keyRepeat: Extension = [
  place.of(canType),
  // Always there, since the text would lose the keyboard if this went away before it became editable.
  EditorView.contentAttributes.of({ tabindex: '0' }),
  isMac
    ? EditorView.domEventObservers({
        // The browser's menu has Paste only where text can be typed.
        mousedown: (e, view) => {
          if (e.button === 2 || e.ctrlKey) setCanType(view, true)
        },
        keydown: (_, view) => followVim(view),
      })
    : [],
]

function followVim(view: EditorView) {
  const vim = getCM(view)?.state.vim
  // The character after `f` or `r` can come from an input method, which needs a place to type.
  setCanType(view, !vim || vim.insertMode || !!vim.expectLiteralNext)
}

/** Call when vim keys are turned on or off. */
export function watchKeyRepeat(view: EditorView) {
  if (!isMac) return
  // Vim says so in the middle of handling a key.
  const follow = () => queueMicrotask(() => view.dom.isConnected && followVim(view))
  follow()
  const cm = getCM(view)
  cm?.on('vim-mode-change', follow)
  cm?.on('vim-keypress', follow)
}
