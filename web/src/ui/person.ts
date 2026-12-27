export type Person = { id: string; name: string; avatar_url?: string | null }

// Eight well-spread hues, so two people are rarely a near match.
const HUES = [25, 62, 105, 152, 195, 258, 305, 350]

/** A person's color, the same everywhere they appear: avatar, cursor, file tree. */
export function personColor(id: string): string {
  let hash = 0
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  // Ids often differ only near the end; mixing the high bits in keeps those apart too.
  const hue = HUES[(Math.imul(hash, 0x9e3779b1) >>> 16) % HUES.length]
  return `light-dark(oklch(0.53 0.14 ${hue}), oklch(0.77 0.12 ${hue}))`
}
