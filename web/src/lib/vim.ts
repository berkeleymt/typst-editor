/** What the vim extension leaves out or words badly: `gd`, and its messages, which it all shows in red. */
import { matchBrackets } from '@codemirror/language'
import { type EditorState, Facet, findClusterBreak, type Line } from '@codemirror/state'
import { type Command, EditorView } from '@codemirror/view'
import { CodeMirror, Vim } from '@replit/codemirror-vim'

import { goToDefinition } from '../lsp/definition'
import { closestPlace, isEdge, placeAt, placeOfLine, positionOf } from './buffer-edit'
import { jumpsOf } from './jumps'
import { isInClosed, sectionsIn, textBetween, typstFileAt } from './multibuffer'
import { isChangingLines } from './redrawn'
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
  const { find, replace } = cursor
  cursor.find = (back) => {
    for (;;) {
      const match = find.call(cursor, back)
      const [from, to] = [cursor.from(), cursor.to()]
      if (!match || !from || !to || !isInClosed(this.cm6.state, this.indexFromPos(from), this.indexFromPos(to))) return match
    }
  }
  cursor.replace = (text) => {
    const { doc } = this.cm6.state
    const line = cursor.from()?.line
    replace(text)
    // Refused, as in a removed line.
    if (this.cm6.state.doc === doc) return
    const done: Replaced = replaced.get(this) ?? { times: 0, lines: 0 }
    replaced.set(this, done)
    done.times++
    if (line !== done.lastLine) done.lines++
    // Where the next match on the same line is, also after a replacement with line breaks.
    done.lastLine = cursor.to()?.line
  }
  return cursor
}

CodeMirror.prototype.getRange = function (from, to) {
  return textBetween(this.cm6.state, this.indexFromPos(from), this.indexFromPos(to))
}
CodeMirror.prototype.getSelections = function () {
  const { state } = this.cm6
  return state.selection.ranges.map(({ from, to }) => textBetween(state, from, to))
}

/** Whether the line at an index is a removed one. */
const isRemoved = ({ cm6: { state } }: CodeMirror, line: number) => {
  const sections = state.field(sectionsIn, false)
  return !!sections && !placeOfLine(sections, line + 1)
}

const { findMatchingBracket, scanForBracket } = CodeMirror.prototype
// Brackets match in the text of their file, not with those of removed lines.
CodeMirror.prototype.findMatchingBracket = function (pos, options) {
  const { state } = this.cm6
  const sections = state.field(sectionsIn, false)
  const at = sections && typstFileAt(state, this.indexFromPos(pos), true)
  if (!sections || !at) return findMatchingBracket.call(this, pos, options)
  const { file, path, offset } = at
  const end = (matchBrackets(file, offset + 1, -1) ?? matchBrackets(file, offset, 1))?.end
  const to = end && positionOf(sections, { path, offset: end.from })
  // It can be in a part of the file that isn't shown.
  return { to: end && typeof to === 'number' && placeAt(sections, to)?.offset === end.from ? this.posFromIndex(to) : undefined }
}
CodeMirror.prototype.scanForBracket = function (pos, ...rest) {
  const sections = this.cm6.state.field(sectionsIn, false)
  const own = sections && placeOfLine(sections, pos.line + 1)
  if (!own) return scanForBracket.call(this, pos, ...rest)
  const current = Object.create(this, { getLine: { value: (line: number) => (placeOfLine(sections, line + 1)?.path === own.path ? this.getLine(line) : '') } }) as CodeMirror
  return scanForBracket.call(current, pos, ...rest)
}

/** Takes a key before Vim does, named as in a keyboard event, and says whether it did. */
export const beforeVim = Facet.define<(view: EditorView, key: string) => boolean>()

const keyNames: Record<string, string> = { '<Space>': ' ', '<Left>': 'ArrowLeft', '<Right>': 'ArrowRight', '<BS>': 'Backspace', '<CR>': 'Enter', '<Home>': 'Home', '<End>': 'End' }
/** Puts a key that was taken before Vim had it in the macro being recorded, for the macro to have all that was typed. */
export function recordKey(key: string) {
  const { macroModeState, registerController } = Vim.getVimGlobalState_()
  if (!macroModeState.isRecording || macroModeState.isPlaying) return
  const name = Object.keys(keyNames).find((name) => keyNames[name] === key) ?? key
  registerController.getRegister(macroModeState.latestRegister).pushText(name)
}

const { handleKey } = Vim
// A macro plays its keys without keyboard events.
Vim.handleKey = function (cm, key, origin) {
  const { cm6 } = cm as CodeMirror
  if (origin === 'macro' && cm6.state.facet(beforeVim).some((take) => take(cm6, keyNames[key] ?? key))) return true
  return handleKey.call(this, cm, key, origin)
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

/** For an editor whose line numbers aren't those of its text. */
type Numbering = {
  /** Where the line with this number starts, or the closest one that is shown. */
  start: (state: EditorState, number: number) => number
  /** The number of the line at `pos`. */
  at: (state: EditorState, pos: number) => number | undefined
  /** The first of these lines that isn't shown. */
  missing: (state: EditorState, from: number, to: number) => number | undefined
}
export const numbering = Facet.define<Numbering, Numbering | undefined>({ combine: ([numbering]) => numbering })

/** The line in the whole text that `number` stands for. */
function lineOf({ state }: EditorView, number: number) {
  const shown = state.facet(numbering)
  return shown ? state.doc.lineAt(shown.start(state, number)).number : Math.min(Math.max(number, 1), state.doc.lines)
}

const firstWordOf = (cm: CodeMirror, line: number) => new CodeMirror.Pos(line, Math.max(cm.getLine(line).search(/\S/), 0))

type MotionArgs = { forward?: boolean; repeat: number; repeatIsExplicit?: boolean; toJumplist?: boolean }
Vim.defineMotion('moveToLineOrEdgeOfDocument', (cm: CodeMirror, _head: unknown, { forward, repeat, repeatIsExplicit, toJumplist }: MotionArgs) => {
  if (!repeatIsExplicit) return firstWordOf(cm, forward ? cm.lastLine() : cm.firstLine())
  // `:5` comes here too, but not into the jump list, and its line was found already.
  return firstWordOf(cm, (toJumplist ? lineOf(cm.cm6, repeat) : Math.min(Math.max(repeat, 1), cm.lineCount())) - 1)
})

/** Makes keys go where a command puts the cursor, with a count, in visual mode and after an operator too. */
export function defineJump(keys: string, command: Command) {
  Vim.defineMotion(keys, (cm: CodeMirror, head: { line: number; ch: number }, { repeat }: MotionArgs, vim, { operator }) => {
    const view = cm.cm6
    const { selection } = view.state
    const start = cm.indexFromPos(head)
    let at = start
    for (let i = 0; i < repeat; i++) {
      // Not from the end of what visual mode has selected.
      view.dispatch({ selection: { anchor: at } })
      if (!command(view)) break
      at = view.state.selection.main.head
    }
    if (at !== start) return cm.posFromIndex(at)
    // Without a place to go, an operator before it does nothing.
    view.dispatch({ selection })
    // It was kept to repeat already, and "." could find a place to go from elsewhere.
    if (operator && !Vim.getVimGlobalState_().macroModeState.isPlaying) vim.lastEditInputState = undefined
    return undefined
  })
  Vim.mapCommand(keys, 'motion', keys, { toJumplist: true }, {})
}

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

/** The editor a command is running in. */
let running: CodeMirror | undefined
/** `:g` runs its command with the line's number in the whole text. */
let isFromGlobal = false

const { operation, getLineNumber } = CodeMirror.prototype

CodeMirror.prototype.getLineNumber = function (handle) {
  isFromGlobal = true
  return getLineNumber.call(this, handle)
}

CodeMirror.prototype.operation = function <T>(run: () => T, force?: boolean) {
  const outer = running
  running = isFromGlobal ? undefined : this
  isFromGlobal = false
  try {
    return operation.call(this, run, force) as T
  } finally {
    running = outer
  }
}

const NUMBER = /^([\d]+)/
const ONLY_A_LINE = /^:*\d+([+-]\d*)*\s*$/

// The extension reads every command with this, typed or repeated, and shows what is thrown.
CodeMirror.StringStream = class extends CodeMirror.StringStream {
  private readonly cm = running
  private first: number | undefined

  match(pattern: string | RegExp, consume?: boolean, caseInsensitive?: boolean) {
    const isEnd = this.string.slice(0, this.pos).endsWith(',')
    const found = super.match(pattern as RegExp, consume, caseInsensitive)
    const view = this.cm?.cm6
    const shown = view?.state.facet(numbering)
    if (!view || !shown || !found || !(pattern instanceof RegExp) || pattern.source !== NUMBER.source) return found
    let number = Number((found as RegExpMatchArray)[1])
    // What is added counts lines of the file too.
    for (let more; (more = super.match(/^([+-])(\d*)/) as RegExpMatchArray | null); ) number += Number(more[1] + (more[2] || 1))
    if (!ONLY_A_LINE.test(this.string)) {
      const { state } = view
      const start = !isEnd ? number : (this.first ?? (/^:*\.,/.test(this.string) ? shown.at(state, state.selection.main.head) : undefined) ?? number)
      const missing = shown.missing(state, Math.min(start, number), Math.max(start, number))
      if (missing !== undefined) throw new Error(`Line ${missing} is not shown here`)
    }
    this.first = number
    const line = String(lineOf(view, number))
    return [line, line] as RegExpMatchArray
  }
} as typeof CodeMirror.StringStream

Vim.defineAction('goToDefinition', (cm: CodeMirror) => {
  if (!goToDefinition(cm.cm6)) vimProblem(cm, 'Definitions can be opened only in Typst files that are being edited')
})
Vim.mapCommand('gd', 'action', 'goToDefinition', {}, { context: 'normal' })

// The extension's own joins with the next line shown, which can be a removed one.
Vim.defineAction('joinLines', (cm: CodeMirror, { repeat, keepSpaces }: { repeat: number; keepSpaces?: boolean }, vim: { visualMode?: boolean }) => {
  const view = cm.cm6
  const { doc } = view.state
  const [start, end] = vim.visualMode ? [cm.getCursor('start').line, cm.getCursor('end').line] : [cm.getCursor().line, cm.lastLine()]
  const sections = view.state.field(sectionsIn, false) ?? []
  const lines: Line[] = []
  for (let index = start; index <= end && (vim.visualMode || lines.length < Math.max(repeat, 2)); index++) {
    const line = doc.line(index + 1)
    if (index > start && isEdge(sections, line.from)) break
    if (!isRemoved(cm, index)) lines.push(line)
  }
  if (vim.visualMode) {
    Vim.exitVisualMode(cm as Parameters<typeof Vim.exitVisualMode>[0], false)
    // It leaves the selection, which would start visual mode again.
    cm.setCursor(start, 0)
  }
  // Refused, saying why.
  if (isRemoved(cm, start)) view.dispatch({ changes: { from: doc.line(start + 1).to, insert: ' ' }, userEvent: 'input' })
  if (lines.length < 2 || isRemoved(cm, start)) return
  const changes = lines.slice(1).map(({ from, text }, i) => {
    const indent = keepSpaces ? 0 : text.length - text.trimStart().length
    return { from: lines[i].to, to: from + indent, insert: keepSpaces || indent === text.length ? '' : ' ' }
  })
  const all = view.state.changes(changes)
  view.dispatch({ changes: all, selection: { anchor: all.mapPos(changes.at(-1)!.from, -1) }, userEvent: 'input' })
  // On the last character, not after it.
  const { line, ch } = cm.posFromIndex(view.state.selection.main.head)
  const text = cm.getLine(line)
  cm.setCursor(line, Math.min(ch, findClusterBreak(text, text.length, false)))
})

type ChangeArgs = { linewise?: boolean; registerName?: string }
type Pos = { line: number; ch: number }
type Selected = { anchor: Pos; head: Pos }
type Operators = { delete: (cm: CodeMirror, args: ChangeArgs, ranges: Selected[]) => Pos; change: (cm: CodeMirror, args: ChangeArgs, ranges: Selected[]) => void }

// What was deleted can be shown as removed lines where the cursor would go. It goes to the text below them, for `p` to put lines there.
Vim.defineOperator('deleteShown', function (this: Operators, cm: CodeMirror, args: ChangeArgs, ranges: Selected[]) {
  const { doc } = cm.cm6.state
  const at = this.delete(cm, args, ranges)
  const { state } = cm.cm6
  const sections = state.field(sectionsIn, false)
  const pos = cm.indexFromPos(at)
  if (!sections || state.doc === doc || placeAt(sections, pos)) return at
  const place = closestPlace(sections, pos)
  return place ? cm.posFromIndex(positionOf(sections, place) ?? pos) : at
} as unknown as Parameters<typeof Vim.defineOperator>[1])
Vim.mapCommand('d', 'operator', 'deleteShown', {}, {})

// The extension's own `c` takes the line break after selected lines too, so typing went into the line below.
Vim.defineOperator('changeSelected', function (this: Operators, cm: CodeMirror, args: ChangeArgs, ranges: Selected[]) {
  if (!args.linewise || cm.state.vim?.visualBlock) return this.change(cm, args, ranges)
  const [{ anchor, head }] = ranges
  const start = cm.state.vim?.visualMode ? anchor : firstWordOf(cm, anchor.line)
  const end = { line: head.line - 1, ch: Infinity }
  Vim.getRegisterController().pushText(args.registerName, 'change', `${cm.getRange(anchor, end)}\n`, true)
  const from = cm.indexFromPos(start)
  cm.cm6.dispatch({ changes: { from, to: cm.indexFromPos(end) }, selection: { anchor: from }, annotations: isChangingLines.of(true), userEvent: 'delete.selection' })
  // Starts typing there, which can be below lines that are now shown as removed.
  const at = cm.getCursor()
  return this.change(cm, { registerName: '_' }, [{ anchor: at, head: at }])
} as Parameters<typeof Vim.defineOperator>[1])
Vim.mapCommand('c', 'operator', 'changeSelected', {}, {})
Vim.mapCommand('C', 'operator', 'changeSelected', { linewise: true }, { context: 'visual' })
Vim.mapCommand('S', 'operator', 'changeSelected', { linewise: true }, { context: 'visual', exitVisualBlock: true })
