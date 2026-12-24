/**
 * Lets the language client work in a multibuffer. The client ties an editor to
 * one file, so to the editor all of the buffer is one file, and what it asks is
 * asked about the file at that place. The answers are put back in the buffer.
 */
import type { LSPClient, WorkspaceFile } from '@codemirror/lsp-client'
import { EditorState, type Extension, Text } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type * as Y from 'yjs'

import { moverBetween, placeAt, rangesOf, type Section } from '@/lib/buffer-edit'
import { liveTextOf } from '@/lib/diff-buffer'
import { sectionsIn } from '@/lib/multibuffer'
import type { TextBefore } from './files'
import { offsetAt, positionAt, type Range } from './positions'

const BUFFER = 'buffer:'

/** A file's text that isn't in an editor of its own. */
export type OpenText = {
  /** With what was just typed. */
  now: () => string
  /** The text that is shared, once the file is left. */
  last: () => string
}

export type Texts = {
  /** Gives the server this text of a file from now on, unless the file is open already. */
  openText: (path: string, text: OpenText) => void
  closeText: (text: OpenText) => void
  fileAt: (path: string) => WorkspaceFile | null
  /** Null outside the session. */
  pathOf: (uri: string) => string | null
}

type Edit = { range: Range } | { insert: Range; replace: Range }
type Item = { textEdit?: Edit; additionalTextEdits?: { range: Range }[] }
type Completions = { items: Item[]; itemDefaults?: { editRange?: Range | { insert: Range; replace: Range } } }
type Location = { uri: string; range: Range }

/** A Typst file that can be typed in at this place, and where in it. */
function askedAt(sections: Section[], pos: number) {
  const place = placeAt(sections, pos)
  const section = place && sections.find(({ file }) => file.path === place.path)
  const text = section && liveTextOf(section.file)
  return text && section.source && place.path.endsWith('.typ') ? { ...place, text, source: section.source.text } : null
}

const textAt = (sections: Section[], path: string) => sections.find(({ file }) => file.path === path)?.source?.text

/** Null unless all of it is shown in one piece. */
function shownIn(sections: Section[], path: string, from: number, to: number) {
  const [range, ...others] = rangesOf(sections, path, from, to)
  const isWhole = range && others.length === 0 && placeAt(sections, range.from)?.offset === from && placeAt(sections, range.to)?.offset === to
  return isWhole ? range : null
}

/** Drops completions that would also change something that isn't shown. */
function completionsIn(answer: Completions | Item[], shown: (range: Range) => Range | null): Completions | null {
  const { items, itemDefaults, ...rest } = Array.isArray(answer) ? { items: answer } : answer
  const editIn = (edit: Range | Edit): Range | Edit | null => {
    if ('start' in edit) return shown(edit)
    if ('insert' in edit) {
      const [insert, replace] = [shown(edit.insert), shown(edit.replace)]
      return insert && replace && { ...edit, insert, replace }
    }
    const range = shown(edit.range)
    return range && { ...edit, range }
  }
  const editRange = itemDefaults?.editRange && editIn(itemDefaults.editRange)
  if (editRange === null) return null
  return {
    ...rest,
    itemDefaults: itemDefaults && { ...itemDefaults, editRange: editRange as Range | undefined },
    items: items.flatMap((item) => {
      const textEdit = item.textEdit && (editIn(item.textEdit) as Edit | null)
      const more = item.additionalTextEdits?.map((edit) => editIn(edit) as { range: Range } | null)
      if (textEdit === null || more?.includes(null)) return []
      return { ...item, textEdit, additionalTextEdits: more as { range: Range }[] | undefined }
    }),
  }
}

function clientFor(client: LSPClient, texts: Texts) {
  let view: EditorView
  const open = new Map<string, OpenText & { of: object }>()
  const sent = new WeakMap<object, object>()
  const sectionsNow = () => view.state.field(sectionsIn)

  function close(path: string) {
    texts.closeText(open.get(path)!)
    open.delete(path)
  }

  function openOnce(path: string, text: Y.Text) {
    if (open.has(path)) return
    const own = { of: text, now: () => textAt(sectionsNow(), path) ?? text.toString(), last: () => text.toString() }
    open.set(path, own)
    texts.openText(path, own)
  }

  async function request(method: string, params: { position: Range['start'] }) {
    const { doc } = view.state
    const sections = sectionsNow()
    const asked = askedAt(sections, offsetAt(doc, params.position))
    if (!asked) return null
    const { path, offset, text, source } = asked
    openOnce(path, text)
    client.sync()
    const { uri } = texts.fileAt(path)!
    const file = Text.of(source.split('\n'))
    const own = { ...params, position: positionAt(file, offset), textDocument: { uri } }
    sent.set(params, own)
    const answer = await client.request<object, unknown>(method, own)
    if (!answer) return null

    const shown = ({ start, end }: Range) => {
      const range = shownIn(sections, path, offsetAt(file, start), offsetAt(file, end))
      return range && { start: positionAt(doc, range.from), end: positionAt(doc, range.to) }
    }
    if (method === 'textDocument/completion') return completionsIn(answer as Completions | Item[], shown)
    if (method === 'textDocument/hover') {
      const hover = answer as { range?: Range }
      return { ...hover, range: (hover.range && shown(hover.range)) ?? undefined }
    }
    if (method === 'textDocument/definition') return [answer as Location | Location[]].flat().map((location) => locationNow(location, sections))
    return answer
  }

  /** In the buffer, if it is shown there. The one who asked may have typed since. */
  function locationNow(location: Location, before: Section[]): Location {
    const path = texts.pathOf(location.uri)
    const [then, now] = path === null ? [] : [textAt(before, path), textAt(sectionsNow(), path)]
    if (path === null || then === undefined || now === undefined) return location
    const offset = moverBetween(then, now)(offsetAt(Text.of(then.split('\n')), location.range.start))
    const at = shownIn(sectionsNow(), path, offset, offset)
    if (!at) return location
    const start = positionAt(view.state.doc, at.from)
    return { uri: BUFFER, range: { start, end: start } }
  }

  const own = {
    activeMappings: [],
    request,
    cancelRequest: (params: object) => client.cancelRequest(sent.get(params) ?? params),
    // Each request does this for the files.
    sync: () => {},
    hasCapability: (name: string) =>
      askedAt(sectionsNow(), view.state.selection.main.head) ? (client as unknown as { hasCapability: (name: string) => boolean | null }).hasCapability(name) : false,
    workspace: {
      files: [],
      getFile: () => null,
      openFile: (_uri: string, _language: string, opened: EditorView) => void (view = opened),
      closeFile: () => [...open.keys()].forEach(close),
    },
  }
  /** Has the server follow the files that are typed in, for what other files say about them, and lets go of those that left the buffer, which can be saved by others. */
  const following = EditorView.updateListener.of(({ state, startState }) => {
    const sections = state.field(sectionsIn)
    if (sections === startState.field(sectionsIn)) return
    for (const { file, isTyped } of sections) {
      const text = isTyped && file.path.endsWith('.typ') && liveTextOf(file)
      if (text) openOnce(file.path, text)
    }
    const shown = new Set(sections.map(({ file }) => liveTextOf(file)))
    for (const [path, { of }] of open) if (!shown.has(of as never) || !sections.some(({ file }) => file.path === path)) close(path)
  })
  return { client: Object.assign(Object.create(client) as LSPClient, own), following }
}

/** The file's own text, without the removed lines that are shown in it. */
const textBefore: TextBefore = (state, pos) => {
  const asked = askedAt(state.field(sectionsIn), pos)
  return asked ? asked.source.slice(0, asked.offset) : ''
}

/** `dataFor` gives what else a file at this path completes with. */
export function bufferLanguage(server: LSPClient, texts: Texts, dataFor: (path: string, before: TextBefore) => Record<string, unknown>): Extension {
  const { client, following } = clientFor(server, texts)
  const data = new Map<string, Record<string, unknown>[]>()
  return [
    client.plugin(BUFFER, 'typst'),
    following,
    // The same object each time, as completions are known by where they come from.
    EditorState.languageData.of((state, pos) => {
      const path = askedAt(state.field(sectionsIn), pos)?.path
      if (path === undefined) return []
      if (!data.has(path)) data.set(path, [dataFor(path, textBefore)])
      return data.get(path)!
    }),
  ]
}
