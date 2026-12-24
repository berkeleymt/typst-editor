import { LSPPlugin } from '@codemirror/lsp-client'
import { Facet } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

import { jumpsOf } from '../lib/jumps'
import { offsetAt, type Position, type Range } from './positions'

type Location = { uri: string; range: Range }

/** Goes to a place in a file that isn't in the editor that asked. */
export const openDefinition = Facet.define<(uri: string, start: Position) => void, (uri: string, start: Position) => void>({ combine: ([open]) => open ?? (() => {}) })

/** False where nothing can be asked about. */
export function goToDefinition(view: EditorView) {
  const plugin = LSPPlugin.get(view)
  if (!plugin) return false
  const { uri, client } = plugin
  // The library keeps this to itself.
  if ((client as unknown as { hasCapability: (name: string) => boolean | null }).hasCapability('definitionProvider') === false) return false
  client.sync()
  const position = plugin.toPosition(view.state.selection.main.head)
  client.request<object, Location | Location[] | null>('textDocument/definition', { textDocument: { uri }, position }).then(
    (answer) => {
      const [found] = [answer ?? []].flat()
      if (!found || !view.dom.isConnected) return
      const { state } = view
      if (found.uri !== uri) return state.facet(openDefinition)(found.uri, found.range.start)
      // Lets Ctrl+O go back.
      state.facet(jumpsOf)?.add(state, state.selection.main.head)
      view.dispatch({ selection: { anchor: offsetAt(state.doc, found.range.start) }, scrollIntoView: true, userEvent: 'select.definition' })
    },
    (error) => plugin.reportError('Find definition failed', error),
  )
  return true
}
