/** Things to put in test documents. */
import { gzipSync } from 'node:zlib'

/** A handbook with contents, included chapters, math and tables: exactly 12 or 52 pages. */
export function handbook(pages: 12 | 52): Record<string, string> {
  const chapters = (pages - 1) / 3
  const files: Record<string, string> = {}
  let main = '#set page(numbering: "1")\n#set heading(numbering: "1.1")\n#outline(depth: 1)\n'
  for (let c = 1; c <= Math.ceil(chapters); c++) {
    const path = `chapters/${String(c).padStart(2, '0')}.typ`
    main += `#pagebreak()\n#include "${path}"\n`
    files[path] = `= Chapter ${c}\n`
    // Four parts take three pages, and three take two.
    const parts = c > chapters ? 3 : 4
    for (let part = 1; part <= parts; part++) {
      files[path] += `
== Part ${part} of ${c}

#lorem(${150 + ((c * 7 + part) % 5) * 10})

$ sum_(i=0)^${c} x_i^${part} = integral_0^1 f(t) dif t $

#table(columns: 3, [Desk], [Lead], [Time], ..range(12).map(i => [${c}.${part} item #i]))

#lorem(80)
`
    }
  }
  return { 'main.typ': main, ...files }
}

/** A one-colour picture. */
export const picture = (colour: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${colour}"/></svg>`

/** A Universe package as it is downloaded. */
export function packageArchive(files: Record<string, string>): Buffer {
  const blocks = Object.entries(files).flatMap(([path, content]) => {
    const data = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(path, 0)
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        0', 148)
    header.write('ustar\x0000', 257)
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

/** The same font under another name of the same length, so it isn't one that comes with Typst. */
export function renamedFont(font: Buffer, from: string, to: string): Buffer {
  const renamed = Buffer.from(font)
  const wide = (text: string) => Buffer.from(text, 'utf16le').swap16()
  for (const [old, now] of [
    [Buffer.from(from), Buffer.from(to)],
    [wide(from), wide(to)],
  ]) {
    for (let at = renamed.indexOf(old); at >= 0; at = renamed.indexOf(old, at + 1)) now.copy(renamed, at)
  }
  return renamed
}
