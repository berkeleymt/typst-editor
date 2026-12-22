/** Colors for Typst source. Line by line and approximate, so it never holds up typing. */
import { type IndentContext, StreamLanguage, type StreamParser } from '@codemirror/language'
import { tags } from '@lezer/highlight'

type Mode = 'markup' | 'code' | 'math'
type State = {
  /** The innermost bracket or `$` we are in, last. `indent` is that of the line it is on. */
  stack: { mode: Mode; close: string; indent: number }[]
  /** How many of `stack` were open before this line and still are. */
  older: number
  /** The indentation of the line with the outermost bracket that this line closes, if that is another line. */
  closed: number | null
  /** Inside a `#…` expression that has no brackets of its own yet. */
  inline: boolean
  comment: number
  raw: string | null
}

const KEYWORDS =
  /^(?:let|set|show|if|else|for|in|while|break|continue|return|import|include|as|context|and|or|not|none|auto|true|false)(?![\w-])/

const mode = (state: State): Mode => (state.inline ? 'code' : (state.stack.at(-1)?.mode ?? 'markup'))

function startLine(state: State) {
  state.older = state.stack.length
  state.closed = null
}

const parser: StreamParser<State> = {
  name: 'typst',
  startState: () => ({ stack: [], older: 0, closed: null, inline: false, comment: 0, raw: null }),
  copyState: (s) => ({ ...s, stack: s.stack.slice() }),
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
    closeBrackets: { brackets: ['(', '[', '{', '"', '$'] },
    indentOnInput: /^\s*[)\]}]$/,
  },
  blankLine: startLine,
  indent(state, after, { simulatedBreak, unit }: IndentContext) {
    const top = state.stack.at(-1)
    if (state.comment > 0 || state.raw || top?.close === '$') return null
    // Not when Enter pushes the bracket down: what is typed next goes before it.
    if (top && after.startsWith(top.close) && simulatedBreak === null) return top.indent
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
    if (state.raw) {
      if (stream.skipTo(state.raw)) {
        stream.match(state.raw)
        state.raw = null
      } else stream.skipToEnd()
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
      state.stack.pop()
      if (state.stack.length < state.older) {
        state.older = state.stack.length
        state.closed = top.indent
      }
      if (top.close === '$') return 'math'
      // `#f(..)` may go on with `[..]`, `(..)` or `.field`; anything else is back to text.
      state.inline = mode({ ...state, inline: false }) !== 'code' && /[[(.]/.test(stream.peek() ?? '')
      return 'bracket'
    }

    if (now === 'markup') {
      if (stream.sol() && stream.match(/^\s*=+\s.*/)) return 'heading'
      if (stream.sol() && stream.match(/^\s*[-+/]\s/)) return 'keyword'
      if (stream.match('#')) {
        state.inline = true
        return 'keyword'
      }
      if (stream.match('$')) {
        state.stack.push({ mode: 'math', close: '$', indent: stream.indentation() })
        return 'math'
      }
      if (stream.match('```')) {
        state.raw = '```'
        return 'string'
      }
      if (stream.match(/^`[^`]*`?/)) return 'string'
      if (stream.match(/^\*[^*\s][^*]*\*/)) return 'strong'
      if (stream.match(/^_[^_\s][^_]*_(?!\w)/)) return 'emphasis'
      if (stream.match(/^@[\w:-]+|^<[\w:-]+>/)) return 'labelName'
      if (stream.match(/^\\./)) return 'escape'
      stream.next()
      stream.eatWhile(/[^#$`*_@<\\/\]]/)
      return null
    }

    if (now === 'math') {
      if (stream.match('#')) {
        state.inline = true
        return 'keyword'
      }
      if (stream.match(/^"[^"]*"?/)) return 'string'
      stream.next()
      stream.eatWhile(/[^#$"/]/)
      return 'math'
    }

    if (stream.eatSpace()) {
      // `#name text`: the expression ends at the space, unless a statement keyword started it.
      if (state.inline && !/#(?:let|set|show|if|for|while|import|include|return|context)\b/.test(stream.string.slice(0, stream.pos))) {
        state.inline = false
      }
      return null
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string'
    if (stream.match(/^\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/)) return 'number'
    if (stream.match(KEYWORDS)) return 'keyword'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*(?=[([])/u)) return 'function'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*(?=\s*:)/u)) return 'propertyName'
    if (stream.match(/^[\p{L}_][\p{L}\p{N}_-]*/u)) {
      if (state.inline && !/[\s.([=]/.test(stream.peek() ?? ' ')) state.inline = false
      return 'variableName'
    }
    const open = stream.next()!
    if (open === '(' || open === '{' || open === '[') {
      state.stack.push({ mode: open === '[' ? 'markup' : 'code', close: { '(': ')', '{': '}', '[': ']' }[open], indent: stream.indentation() })
      state.inline = false
      return 'bracket'
    }
    if (open === '$') {
      state.stack.push({ mode: 'math', close: '$', indent: stream.indentation() })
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
  startState: (): State => ({ stack: [{ mode: 'code', close: '', indent: 0 }], older: 0, closed: null, inline: false, comment: 0, raw: null }),
})
