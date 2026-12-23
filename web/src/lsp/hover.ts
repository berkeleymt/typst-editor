/**
 * What shows when the pointer rests on a name: its signature, what it does, and
 * the parameters that are explained. tinymist also lists every other parameter
 * with its type, which the signature already says.
 */
import { LSPPlugin } from '@codemirror/lsp-client'
import type { Text } from '@codemirror/state'
import { type EditorView, hoverTooltip, type Tooltip } from '@codemirror/view'
import { marked, type Token } from 'marked'

type Position = { line: number; character: number }
type Hover = { contents: string; range?: { start: Position; end: Position } }
type Docs = { signature: string | null; about: string; parameters: { name: string; about: string }[]; links: string }

const isCode = (token: Token | undefined, lang: string) => token?.type === 'code' && token.lang === lang
const source = (tokens: Token[]) =>
  tokens
    .map((token) => token.raw)
    .join('')
    .trim()

/** `let f(a: any) = str;` as `f(a) -> str`, leaving out every `any`; anything but a function stays as it is. */
function tidy(signature: string) {
  const text = signature.trim().replace(/;$/, '')
  if (!/^let [^\s(=]+\(/.test(text)) return text
  return text
    .slice('let '.length)
    .replace(/\) = any$/, ')')
    .replace(/\) = ([^\n]+)$/, ') -> $1')
    .replace(/^( {2}[^\s:]+): any(?=,$| = )/gm, '$1')
}

function readDocs(markdown: string): Docs {
  const all = marked.lexer(markdown)
  const signature = isCode(all[0], 'typc') ? tidy((all.shift() as { text: string }).text) : null
  // Links about the whole name, like "Open docs", come last, after a line of their own.
  const line = all.findLastIndex((token) => token.type === 'hr')
  const end = line >= 0 && /^\[Open [^\n]*$/.test(source(all.slice(line + 1))) ? line : all.length
  const tokens = all.slice(0, end).filter((token) => token.type !== 'hr')
  const about: Token[] = []
  const parameters: { name: string; about: Token[] }[] = []
  let section = about
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.type === 'heading') {
      if (/^(Positional|Named|Rest) Parameters$/.test(token.text) || token.text === 'Sampled Values') continue
      // A parameter's heading is followed by its type; a heading in someone's text isn't.
      const next = tokens[i + 1]?.type === 'space' ? i + 2 : i + 1
      const type = tokens[next]
      if (token.depth === 2 && isCode(type, 'typc') && /^type:/.test((type as { text: string }).text)) {
        section = []
        parameters.push({ name: token.text.replace(/ \((positional|named|rest)\)$/, ''), about: section })
        i = next
        continue
      }
    }
    section.push(token)
  }
  return {
    signature,
    about: source(about),
    parameters: parameters.map(({ name, about }) => ({ name, about: source(about) })).filter(({ about }) => about !== ''),
    links: source(all.slice(end + 1)),
  }
}

function element(tag: string, className?: string, html?: string) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (html !== undefined) node.innerHTML = html
  return node
}

function render(plugin: LSPPlugin, { signature, about, parameters, links }: Docs) {
  const html = (markdown: string) => plugin.docToHTML(markdown, 'markdown')
  const dom = element('div', 'cm-docs')
  if (signature) dom.append(element('div', 'cm-docs-signature', html(`\`\`\`typc\n${signature}\n\`\`\``)))
  if (about) dom.append(element('div', 'cm-docs-text', html(about)))
  if (parameters.length > 0) {
    const list = element('dl', 'cm-docs-parameters')
    for (const parameter of parameters) {
      const name = element('dt')
      name.textContent = parameter.name
      list.append(name, element('dd', 'cm-docs-text', html(parameter.about)))
    }
    dom.append(list)
  }
  if (links) dom.append(element('div', 'cm-docs-text cm-docs-links', html(links)))
  return dom
}

function offset(doc: Text, { line, character }: Position) {
  const { from, to } = doc.line(Math.min(line + 1, doc.lines))
  return Math.min(from + character, to)
}

async function docsAt(view: EditorView, pos: number): Promise<Tooltip | null> {
  // On something shown between the lines, the position is that of the code after it.
  if (view.contentDOM.querySelector(':scope > [contenteditable=false]:hover')) return null
  const plugin = LSPPlugin.get(view)
  if (!plugin) return null
  plugin.client.sync()
  const hover = await plugin.client.request<object, Hover | null>('textDocument/hover', {
    position: plugin.toPosition(pos),
    textDocument: { uri: plugin.uri },
  })
  if (!hover) return null
  const docs = readDocs(hover.contents)
  if (!docs.signature && !docs.about && !docs.links && docs.parameters.length === 0) return null
  const { doc } = view.state
  return {
    pos: hover.range ? offset(doc, hover.range.start) : pos,
    end: hover.range ? offset(doc, hover.range.end) : pos,
    above: true,
    create: () => ({ dom: render(plugin, docs) }),
  }
}

export const hoverDocs = () => hoverTooltip(docsAt, { hideOn: (tr) => tr.docChanged })
