/** Completes the workspace's file names inside strings like `image("…")`; tinymist can't list files in a browser. */
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete'

const IMAGE = /\.(png|jpe?g|gif|webp|svg|pdf)$/i
const TYPST = /\.typ$/i
const DATA = /\.(csv|json|ya?ml|toml|xml|cbor|txt|bib)$/i

/** What comes right before the quote, and which files make sense there. */
const PLACES: [RegExp, RegExp][] = [
  [/\bimage\(\s*$/, IMAGE],
  [/#?\b(include|import)\s+$/, TYPST],
  [/\b(csv|json|yaml|toml|xml|cbor|read|bibliography)\(\s*$/, DATA],
]

/** `path` as written in a file in the folder `from`. */
function relative(from: string[], path: string) {
  const to = path.split('/')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++
  return '../'.repeat(from.length - shared) + to.slice(shared).join('/')
}

export function completeFiles(path: string, files: () => string[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const typed = /^(.*)"([^"]*)$/.exec(line.text.slice(0, context.pos - line.from))
    if (!typed || typed[2].startsWith('@')) return null
    const wanted = PLACES.find(([before]) => before.test(typed[1]))?.[1]
    if (!wanted) return null
    const folder = path.split('/').slice(0, -1)
    const options = files()
      .filter((file) => wanted.test(file) && file !== path)
      .map((file) => ({ label: typed[2].startsWith('/') ? `/${file}` : relative(folder, file), type: 'text' }))
    return { from: context.pos - typed[2].length, options, validFor: /^[^"]*$/ }
  }
}
