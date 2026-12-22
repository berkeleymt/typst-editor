/** Colors for Typst source. Line by line and approximate, so it never holds up typing. */
import { StreamLanguage, type StreamParser, StringStream } from '@codemirror/language'
import type { Text } from '@codemirror/state'
import { tags } from '@lezer/highlight'

type Mode = 'markup' | 'code' | 'math'
/** Inside a `#…` that is not in brackets here. A statement, like `#let`, has spaces in it; an expression ends at one. */
type Inline = false | 'expression' | 'statement'
type State = {
  /** The innermost bracket or `$` we are in, last. */
  stack: { mode: Mode; close: string; after?: Inline }[]
  inline: Inline
  comment: number
  raw: string | null
}

const KEYWORDS =
  /^(?:let|set|show|if|else|for|in|while|break|continue|return|import|include|as|context|and|or|not|none|auto|true|false)(?![\w-])/

const STATEMENT = /^(?:let|set|show|if|for|while|import|include|return|context)\b/

const mode = (state: State): Mode => (state.inline ? 'code' : (state.stack.at(-1)?.mode ?? 'markup'))

const parser: StreamParser<State> = {
  name: 'typst',
  startState: () => ({ stack: [], inline: false, comment: 0, raw: null }),
  copyState: (s) => ({ ...s, stack: s.stack.slice() }),
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
    closeBrackets: { brackets: ['(', '[', '{', '"', '$'] },
  },
  token(stream, state) {
    if (stream.sol() && state.inline) state.inline = false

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
      if (top.close === '$') return 'math'
      // `#f(..)` may go on with `[..]`, `(..)` or `.field`; anything else is back to text.
      // So may a statement: `#let f(..) = ..`, `#if a [..] else [..]`.
      const goesOn = top.after === 'statement' && (top.close === ')' || stream.match(/^\s*else\b/, false))
      if (goesOn) state.inline = 'statement'
      else state.inline = mode({ ...state, inline: false }) !== 'code' && /[[(.]/.test(stream.peek() ?? '') && 'expression'
      return 'bracket'
    }

    if (now !== 'math') {
      const fence = stream.match(/^`{3,}/)
      if (fence) {
        state.raw = (fence as RegExpMatchArray)[0]
        return 'string'
      }
      if (stream.match(/^`[^`]*`?/)) return 'string'
    }

    if (now === 'markup') {
      if (stream.sol() && stream.match(/^\s*=+\s.*/)) return 'heading'
      if (stream.sol() && stream.match(/^\s*[-+/]\s/)) return 'keyword'
      if (stream.match('#')) {
        state.inline = stream.match(STATEMENT, false) ? 'statement' : 'expression'
        return 'keyword'
      }
      if (stream.match('$')) {
        state.stack.push({ mode: 'math', close: '$' })
        return 'math'
      }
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
        state.inline = stream.match(STATEMENT, false) ? 'statement' : 'expression'
        return 'keyword'
      }
      if (stream.match(/^"[^"]*"?/)) return 'string'
      stream.next()
      stream.eatWhile(/[^#$"/]/)
      return 'math'
    }

    if (stream.eatSpace()) {
      if (state.inline === 'expression') state.inline = false
      return null
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string'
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
      state.stack.push({ mode: open === '[' ? 'markup' : 'code', close: { '(': ')', '{': '}', '[': ']' }[open], after: state.inline })
      state.inline = false
      return 'bracket'
    }
    if (open === '$') {
      state.stack.push({ mode: 'math', close: '$' })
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
  startState: (): State => ({ stack: [{ mode: 'code', close: '' }], inline: false, comment: 0, raw: null }),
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
    if (n >= from && state.comment === 0 && !state.raw && mode({ ...state, inline: false }) === 'markup') return doc.line(n)
  }
  return doc.line(from)
}
