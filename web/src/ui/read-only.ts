import { EditorState, type Extension, StateEffect, StateField } from '@codemirror/state'
import { EditorView, showTooltip, type Tooltip } from '@codemirror/view'
import { getCM } from '@replit/codemirror-vim'

const show = StateEffect.define<string | null>()

const hint = StateField.define<Tooltip | null>({
  create: () => null,
  update(shown, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(show)) continue
      const words = effect.value
      return words === null ? null : { pos: tr.state.selection.main.head, above: true, create: () => ({ dom: bubble(words) }) }
    }
    return tr.selection ? null : shown
  },
  provide: (field) => showTooltip.from(field),
})

function bubble(words: string) {
  const dom = document.createElement('div')
  dom.className = 'cm-readOnlyHint'
  dom.setAttribute('role', 'status')
  dom.textContent = words
  return dom
}

// Vim's keys move the cursor even in text that can't change, so with them on it shows.
const look = EditorView.theme({
  '.cm-scroller:not(.cm-vimMode) .cm-cursorLayer': { display: 'none' },
  '.cm-content': { caretColor: 'transparent' },
  '.cm-scroller:not(.cm-vimMode) :is(.cm-activeLine, .cm-activeLineGutter)': { backgroundColor: 'transparent', color: 'inherit' },
  '.cm-readOnlyHint': { padding: '4px 9px' },
})

const startsInsert = new Set(['i', 'I', 'a', 'A', 'o', 'O'])

/** Text to read: no cursor unless vim keys are on, and trying to change it says `words` where you are. */
export function readOnlyText(words: string): Extension {
  let timer = 0
  const tell = (view: EditorView) => {
    window.clearTimeout(timer)
    view.dispatch({ effects: [show.of(words), EditorView.scrollIntoView(view.state.selection.main.head)] })
    timer = window.setTimeout(() => view.dom.isConnected && view.dispatch({ effects: show.of(null) }), 3000)
    return true
  }
  return [
    EditorState.readOnly.of(true),
    hint,
    look,
    EditorView.domEventHandlers({
      beforeinput: (_, view) => tell(view),
      paste: (_, view) => tell(view),
      cut: (_, view) => tell(view),
      keydown(event, view) {
        // The editor's own keys for deleting stop these before they become input.
        if (!getCM(view) && (event.key === 'Backspace' || event.key === 'Delete')) return tell(view)
        // Vim takes these keys itself, and ignores them in text that can't change.
        const vim = getCM(view)?.state.vim
        const isCommand = vim?.visualMode || vim?.inputState.operator || vim?.inputState.keyBuffer.length
        if (vim && !isCommand && !event.ctrlKey && !event.metaKey && startsInsert.has(event.key)) return tell(view)
        return false
      },
    }),
  ]
}
