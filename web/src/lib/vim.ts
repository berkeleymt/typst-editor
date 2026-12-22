/** What the vim extension leaves out or words badly: `gd`, and its messages, which it all shows in red. */
import { jumpToDefinition } from '@codemirror/lsp-client'
import { EditorView } from '@codemirror/view'
import { CodeMirror, getCM, Vim } from '@replit/codemirror-vim'

const PROBLEM = /^(\w*Error:|Invalid |No |Not |Unknown |Argument |Regular Expression missing|Substitutions should)/

/** Shows a message where vim's own go. */
export function vimProblem(cm: CodeMirror, text: string) {
  const message = document.createElement('div')
  message.className = 'cm-vim-message cm-vim-problem'
  message.textContent = text
  cm.openNotification(message, { bottom: true, duration: 15000 })
}

const count = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`

type Replaced = { times: number; lines: number; lastLine?: number }
/** What the last `:s` in each editor replaced. The number in the extension's own message counts matches it left alone too. */
const replaced = new WeakMap<CodeMirror, Replaced>()

const { getSearchCursor, openNotification } = CodeMirror.prototype

CodeMirror.prototype.getSearchCursor = function (query, pos) {
  replaced.delete(this)
  const cursor = getSearchCursor.call(this, query, pos)
  const { replace } = cursor
  cursor.replace = (text) => {
    const done: Replaced = replaced.get(this) ?? { times: 0, lines: 0 }
    replaced.set(this, done)
    done.times++
    if (cursor.from()?.line !== done.lastLine) done.lines++
    replace(text)
    // Where the next match on the same line is, also after a replacement with line breaks.
    done.lastLine = cursor.to()?.line
  }
  return cursor
}

CodeMirror.prototype.openNotification = function (template, options) {
  const message = template instanceof HTMLElement && (template.matches('.cm-vim-message') ? template : template.querySelector('.cm-vim-message'))
  if (message) {
    const text = message.textContent ?? ''
    if (/^(Found \d+ matches|No matches found) for pattern: /.test(text)) {
      const done = replaced.get(this)
      replaced.delete(this)
      const { readOnly } = this.cm6.state
      message.classList.toggle('cm-vim-problem', readOnly)
      message.textContent = readOnly ? 'This file is read only' : done ? `${count(done.times, 'substitution')} on ${count(done.lines, 'line')}` : 'Nothing replaced'
    } else {
      message.textContent = text.replace(/ \(set nopcre to use vim regexps\)$/, '')
      message.classList.toggle('cm-vim-problem', PROBLEM.test(text))
    }
  }
  return openNotification.call(this, template, options)
}

// All editors share the list of jumps, and a position in one file means nothing in another.
const { jumpList } = Vim.getVimGlobalState_()
const { add, move } = jumpList
let lastJumpIn: unknown
jumpList.add = (cm, from, to) => {
  // `add` leaves out `from` when the last position is the same, also when that one is in another file.
  if (cm !== lastJumpIn) add(cm, from, from)
  lastJumpIn = cm
  add(cm, from, to)
}
jumpList.move = (cm, offset) => {
  const mark = move(cm, offset)
  return mark?.cm === cm ? mark : undefined
}

/** The editor a definition was last asked for in. */
let askedIn: EditorView | undefined

export function goToDefinition(view: EditorView) {
  askedIn = view
  return jumpToDefinition(view)
}

Vim.defineAction('goToDefinition', (cm: CodeMirror) => {
  if (!goToDefinition(cm.cm6)) vimProblem(cm, 'Definitions can be opened only in Typst files that are being edited')
})
Vim.mapCommand('gd', 'action', 'goToDefinition', {}, { context: 'normal' })

/** Lets Ctrl+O go back from a definition in the same file. In another file, there is nothing of this one to go back to. */
export const definitionJumps = EditorView.updateListener.of(({ view, startState, state, transactions }) => {
  const cm = getCM(view)
  if (!cm || view !== askedIn || !transactions.some((transaction) => transaction.isUserEvent('select.definition'))) return
  const [from, to] = [startState, state].map((at) => cm.posFromIndex(at.selection.main.head))
  jumpList.add(cm, from, to)
})
