/** Colors for Typst source. Line by line and approximate, so it never holds up typing. */
import { type IndentContext, StreamLanguage, type StreamParser, StringStream } from '@codemirror/language'
import type { Text } from '@codemirror/state'
import { tags } from '@lezer/highlight'

type Mode = 'markup' | 'code' | 'math'
/** Inside a `#…` that is not in brackets here. A statement, like `#let`, has spaces in it; an expression ends at one. */
type Inline = false | 'expression' | 'statement'
type State = {
  /** The innermost bracket or `$` we are in, last. `indent` is that of the line it is on,
   *  and `nested` counts the brackets in its text that are only text, as in `[see [1]]`.
   *  `after` is what goes on once it closes. */
  stack: { mode: Mode; close: string; indent: number; nested?: number; after?: Inline }[]
  /** How many of `stack` were open before this line and still are. */
  older: number
  /** The indentation of the line with the outermost bracket that this line closes, if that is another line. */
  closed: number | null
  inline: Inline
  comment: number
  /** What closes the raw text or string we are in. */
  raw: string | null
}

const KEYWORDS =
  /^(?:let|set|show|if|else|for|in|while|break|continue|return|import|include|as|context|and|or|not|none|auto|true|false)(?![\w-])/

const STATEMENT = /^(?:let|set|show|if|for|while|import|include|return|context)\b/

/** What the innermost bracket has in it, when no `#…` is going on there. */
const around = (state: State): Mode => state.stack.at(-1)?.mode ?? 'markup'
const mode = (state: State): Mode => (state.inline ? 'code' : around(state))

/** What the editor's commands for comments and brackets go by. */
export const typstTokens = {
  commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
  closeBrackets: { brackets: ['(', '[', '{', '"', '$'] },
  indentOnInput: /^\s*[)\]}]$/,
}

function startLine(state: State) {
  state.older = state.stack.length
  state.closed = null
}

const startIn = (stack: State['stack']) => (): State => ({ stack: stack.slice(), older: 0, closed: null, inline: false, comment: 0, raw: null })

/** A `#` in text or math, and whether a statement or an expression follows it. */
function hash(stream: StringStream, state: State) {
  if (!stream.match('#')) return false
  state.inline = stream.match(STATEMENT, false) ? 'statement' : 'expression'
  return true
}

function openMath(stream: StringStream, state: State) {
  state.stack.push({ mode: 'math', close: '$', indent: stream.indentation() })
}

const parser: StreamParser<State> = {
  name: 'typst',
  startState: startIn([]),
  copyState: (s) => ({ ...s, stack: s.stack.slice() }),
  languageData: typstTokens,
  blankLine: startLine,
  indent(state, after, { simulatedBreak, unit }: IndentContext) {
    const top = state.stack.at(-1)
    if (state.comment > 0 || state.raw || top?.close === '$') return null
    // Not when Enter pushes the bracket down: what is typed next goes before it.
    if (top && !top.nested && after.startsWith(top.close) && simulatedBreak === null) return top.indent
    // Deeper lines mean something in text, as in lists, so only its first line is given an indentation.
    if (top && (top.mode === 'code' || state.stack.length > state.older)) return top.indent + unit
    return state.closed
  },
  token(stream, state) {
    if (stream.sol()) {
      state.inline = false
      startLine(state)
    }

    if (state.comment > 0) {
      while (!stream.eol()) {
        if (stream.match('/*')) state.comment++
        else if (stream.match('*/')) {
          if (--state.comment === 0) break
        } else stream.next()
      }
      return 'comment'
    }
    // The closing quote is a token of its own, so that before it we are still in the string.
    if (state.raw) {
      if (stream.match(state.raw)) state.raw = null
      else if (state.raw === '"') stream.match(/^(?:[^"\\]|\\.?)+/)
      else if (!stream.skipTo(state.raw)) stream.skipToEnd()
      return 'string'
    }
    if (stream.match('/*')) {
      state.comment = 1
      return 'comment'
    }
    // Not the slashes of a web address.
    if (stream.match('//')) {
      if (stream.start > 0 && stream.string[stream.start - 1] === ':') return null
      stream.skipToEnd()
      return 'comment'
    }

    const now = mode(state)
    const top = state.stack.at(-1)

    if (top && stream.peek() === top.close) {
      stream.next()
      if (top.nested) {
        state.stack[state.stack.length - 1] = { ...top, nested: top.nested - 1 }
        return null
      }
      state.stack.pop()
      if (state.stack.length < state.older) {
        state.older = state.stack.length
        state.closed = top.indent
      }
      if (top.close === '$') return 'math'
      // `#f(..)` may go on with `[..]`, `(..)` or `.field`; anything else is back to text.
      // So may a statement: `#let f(..) = ..`, `#if a [..] else [..]`.
      const goesOn = top.after === 'statement' && (top.close === ')' || stream.match(/^\s*else\b/, false))
      if (goesOn) state.inline = 'statement'
      else state.inline = around(state) !== 'code' && /[[(.]/.test(stream.peek() ?? '') && 'expression'
      return 'bracket'
    }

    if (now !== 'math') {
      const fence = (stream.match(/^`+/) as RegExpMatchArray | null)?.[0]
      if (fence) {
        // Two are empty raw text.
        if (fence.length !== 2) state.raw = fence
        return 'string'
      }
    }

    if (now === 'markup') {
      if (stream.sol() && stream.match(/^\s*=+\s.*/)) return 'heading'
      if (stream.sol() && stream.match(/^\s*[-+/]\s/)) return 'keyword'
      if (hash(stream, state)) return 'keyword'
      if (stream.match('$')) {
        openMath(stream, state)
        return 'math'
      }
      if (stream.match(/^\*[^*\s][^*]*\*/)) return 'strong'
      if (stream.match(/^_[^_\s][^_]*_(?!\w)/)) return 'emphasis'
      if (stream.match(/^@[\w:-]+|^<[\w:-]+>/)) return 'labelName'
      if (stream.match(/^\\./)) return 'escape'
      if (stream.match('[')) {
        if (top) state.stack[state.stack.length - 1] = { ...top, nested: (top.nested ?? 0) + 1 }
        return null
      }
      stream.next()
      stream.eatWhile(/[^#$`*_@<\\/[\]]/)
      return null
    }

    if (now === 'math') {
      if (hash(stream, state)) return 'keyword'
      if (stream.match(/^"[^"]*"?/)) return 'string'
      stream.next()
      stream.eatWhile(/[^#$"/]/)
      return 'math'
    }

    if (stream.eatSpace()) {
      if (state.inline === 'expression') state.inline = false
      return null
    }
    if (stream.match('"')) {
      state.raw = '"'
      return 'string'
    }
    if (stream.match(/^\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/)) return 'number'
    if (stream.match(KEYWORDS)) return 'keyword'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*(?=[([])/u)) return 'function'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*(?=\s*:)/u)) return 'propertyName'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*/u)) {
      if (state.inline === 'expression' && !/[\s.([=]/.test(stream.peek() ?? ' ')) state.inline = false
      return 'variableName'
    }
    const open = stream.next()!
    if (open === '(' || open === '{' || open === '[') {
      state.stack.push({ mode: open === '[' ? 'markup' : 'code', close: { '(': ')', '{': '}', '[': ']' }[open], indent: stream.indentation(), after: state.inline })
      state.inline = false
      return 'bracket'
    }
    if (open === '$') {
      openMath(stream, state)
      state.inline = false
      return 'math'
    }
    if (open === ';') state.inline = false
    return 'operator'
  },
}

const tokenTable = { function: tags.function(tags.variableName), math: tags.special(tags.string) }

export const typstSyntax = StreamLanguage.define({ ...parser, tokenTable })

/** Typst that is code from its first letter, without a `#`, like a signature. */
export const typstCode = StreamLanguage.define({
  ...parser,
  tokenTable,
  name: 'typst-code',
  startState: startIn([{ mode: 'code', close: '', indent: 0 }]),
})

/** The first line from `from` on that ends in text, where a `#…` can follow, and not inside code, math, raw text or a comment. */
export function lineEndingInText(doc: Text, from: number) {
  const state = parser.startState!(2)
  for (let n = 1; n <= doc.lines; n++) {
    const stream = new StringStream(doc.line(n).text, 2, 2)
    while (!stream.eol()) {
      stream.start = stream.pos
      parser.token(stream, state)
      if (stream.pos === stream.start) stream.next()
    }
    if (n >= from && state.comment === 0 && !state.raw && around(state) === 'markup') return doc.line(n)
  }
  return doc.line(from)
}
