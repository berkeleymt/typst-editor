import type { Content } from './contents'

const TYPES = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
])

/** A file's content as an image to draw; null if there is none or it isn't an image. The server doesn't say what type a file is. */
export function imageOf(content: Content | undefined, path: string): Blob | null {
  const type = TYPES.get(/\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? '')
  if (!type || !content || content.kind === 'missing') return null
  return new Blob([content.kind === 'text' ? content.text : content.bytes], { type })
}

export function isSame(a: Content | undefined, b: Content | undefined) {
  if (a?.kind === 'text' && b?.kind === 'text') return a.text === b.text
  if (a?.kind !== 'binary' || b?.kind !== 'binary' || a.bytes.byteLength !== b.bytes.byteLength) return false
  const other = new Uint8Array(b.bytes)
  return new Uint8Array(a.bytes).every((byte, i) => byte === other[i])
}
