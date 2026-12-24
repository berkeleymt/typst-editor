/** What the vim extension leaves out or words badly: `gd`, and its messages, which it all shows in red. */
import { jumpToDefinition } from '@codemirror/lsp-client'
import { type EditorState, Facet } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { CodeMirror, Vim } from '@replit/codemirror-vim'

import { jumpsOf } from './jumps'
import { rowAtTop } from './view'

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

// The extension's own list has positions only, for whichever file is open.
const { jumpList } = Vim.getVimGlobalState_()
type Cm = Parameters<typeof jumpList.add>[0]
const stateOf = (cm: Cm) => (cm as unknown as CodeMirror).cm6.state
jumpList.add = (cm, from) => stateOf(cm).facet(jumpsOf)?.add(stateOf(cm), cm.indexFromPos(from))
jumpList.find = (cm) => {
  const offset = stateOf(cm).facet(jumpsOf)?.last(stateOf(cm))
  return offset === undefined ? undefined : cm.posFromIndex(offset)
}
jumpList.move = (cm, by) => {
  const offset = stateOf(cm).facet(jumpsOf)?.walk(stateOf(cm), by)
  // Only its place is looked at.
  return offset === undefined ? undefined : ({ find: () => cm.posFromIndex(offset) } as ReturnType<typeof jumpList.move>)
}

/** Where the line with this number starts, in an editor whose line numbers aren't those of its text. */
export const lineNumbered = Facet.define<(state: EditorState, number: number) => number, ((state: EditorState, number: number) => number) | undefined>({ combine: ([start]) => start })

/** The line in the whole text that `number` stands for. */
function lineOf({ state }: EditorView, number: number) {
  const start = state.facet(lineNumbered)
  return start ? state.doc.lineAt(start(state, number)).number : Math.min(Math.max(number, 1), state.doc.lines)
}

const firstWordOf = (cm: CodeMirror, line: number) => new CodeMirror.Pos(line, Math.max(cm.getLine(line).search(/\S/), 0))

type MotionArgs = { forward?: boolean; repeat: number; repeatIsExplicit?: boolean; toJumplist?: boolean }
Vim.defineMotion('moveToLineOrEdgeOfDocument', (cm: CodeMirror, _head: unknown, { forward, repeat, repeatIsExplicit, toJumplist }: MotionArgs) => {
  if (!repeatIsExplicit) return firstWordOf(cm, forward ? cm.lastLine() : cm.firstLine())
  // `:5` comes here too, but not into the jump list, and its line was found already.
  return firstWordOf(cm, (toJumplist ? lineOf(cm.cm6, repeat) : Math.min(Math.max(repeat, 1), cm.lineCount())) - 1)
})

/** How much of the top is covered, as by a header. */
const coveredAt = (view: EditorView) => Math.max(0, ...view.state.facet(EditorView.scrollMargins).map((margins) => margins(view)?.top ?? 0))

Vim.defineMotion('moveToTopLine', (cm: CodeMirror, _head: unknown, { repeat }: MotionArgs) => {
  const { doc } = cm.cm6.state
  const top = doc.lineAt(rowAtTop(cm.cm6, coveredAt(cm.cm6) + 6)).number
  return firstWordOf(cm, Math.min(top + repeat - 1, doc.lines) - 1)
})

Vim.defineAction('scrollToCursor', ({ cm6: view }: CodeMirror, { position }: { position?: string }) => {
  const y = position === 'top' ? 'start' : position === 'bottom' ? 'end' : 'center'
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y, yMargin: 0 }) })
})

const LINES = /^(:*\s*)(\d+)?([^,\d\sa-zA-Z]*(?:[+-]\d*)*)(?:(,)(\d+)?)?/

const { openDialog } = CodeMirror.prototype

// The numbers in `:5,10d` are read deep inside the extension, and it keeps what was typed for its history.
CodeMirror.prototype.openDialog = function (template, callback, options) {
  const isCommand = template instanceof HTMLElement && template.textContent?.startsWith(':')
  if (!isCommand || !callback || !this.cm6.state.facet(lineNumbered)) return openDialog.call(this, template, callback, options)
  const inText = (command: string) =>
    command.replace(LINES, (_, start, from, more, comma, to) => [start, from && lineOf(this.cm6, Number(from)), more, comma, to && lineOf(this.cm6, Number(to))].join(''))
  const run = (command: string, ...rest: unknown[]) => {
    const { StringStream } = CodeMirror
    CodeMirror.StringStream = class extends StringStream {
      constructor(text: string) {
        super(text === command ? inText(text) : text)
      }
    } as typeof StringStream
    try {
      return callback(command, ...rest)
    } finally {
      CodeMirror.StringStream = StringStream
    }
  }
  return openDialog.call(this, template, run, options)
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

/** Lets Ctrl+O go back from a definition in the same file. */
export const definitionJumps = EditorView.updateListener.of(({ view, startState, transactions }) => {
  if (view !== askedIn || !transactions.some((transaction) => transaction.isUserEvent('select.definition'))) return
  startState.facet(jumpsOf)?.add(startState, startState.selection.main.head)
})
