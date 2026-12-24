/** Completes the workspace's file names inside strings like `image("…")`; tinymist can't list files in a browser. */
import { type Completion, type CompletionContext, type CompletionResult, insertCompletionText, pickedCompletion } from '@codemirror/autocomplete'
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

export const IMAGE = /\.(png|jpe?g|gif|webp|svg|pdf)$/i
const TYPST = /\.typ$/i
const DATA = /\.(csv|json|ya?ml|toml|xml|cbor|txt|bib)$/i

/** What comes right before the quote, and which files make sense there. */
const PLACES: [RegExp, RegExp][] = [
  [/\bimage\(\s*$/, IMAGE],
  [/#?\b(include|import)\s+$/, TYPST],
  [/\b(csv|json|yaml|toml|xml|cbor|read|bibliography)\(\s*$/, DATA],
]

/** `path` as written in a file in the folder `from`. */
export function relative(from: string[], path: string) {
  const to = path.split('/')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++
  return '../'.repeat(from.length - shared) + to.slice(shared).join('/')
}

/** Puts the name in place of the whole string, also what is after the cursor. */
function replaceString(view: EditorView, completion: Completion, from: number, to: number) {
  const after = view.state.sliceDoc(to, view.state.doc.lineAt(to).to)
  // An even number of quotes means that this string has no end yet, and the next one starts another.
  const closed = (after.replace(/\\./g, '').match(/"/g)?.length ?? 0) % 2 === 1
  const rest = (closed && /^(?:[^"\\]|\\.)*(?=")/.exec(after)?.[0]) || ''
  view.dispatch({
    ...insertCompletionText(view.state, completion.label, from, to + rest.length),
    annotations: pickedCompletion.of(completion),
  })
}

export type TextBefore = (state: EditorState, pos: number) => string
const textBefore: TextBefore = (state, pos) => state.sliceDoc(0, pos)

/** `before` gives the text of the file up to a position. */
export function completeFiles(path: string, files: () => string[], before: TextBefore = textBefore) {
  return (context: CompletionContext): CompletionResult | null => {
    const { state, pos } = context
    const text = before(state, pos)
    const typed = /"([^"\n]*)$/.exec(text.slice(text.lastIndexOf('\n') + 1))?.[1]
    if (typed === undefined || typed.startsWith('@')) return null
    const from = pos - typed.length
    // The call may start on a line above.
    const call = text.slice(0, -typed.length - 1).slice(-200)
    const wanted = PLACES.find(([place]) => place.test(call))?.[1]
    if (!wanted) return null
    const fromRoot = typed.startsWith('/')
    const folder = path.split('/').slice(0, -1)
    const options = files()
      .filter((file) => wanted.test(file) && file !== path)
      .map((file) => ({ label: fromRoot ? `/${file}` : relative(folder, file), type: 'text', apply: replaceString }))
    return {
      from,
      options,
      validFor: (text) => /^(?!@)[^"]*$/.test(text) && text.startsWith('/') === fromRoot,
    }
  }
}
