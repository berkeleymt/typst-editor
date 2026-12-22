import { readdir, readFile, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

import { unplugin as stylex } from '@stylexjs/unplugin'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const server = process.env.SERVER_URL ?? 'http://localhost:3000'

/** In development StyleX serves its CSS from its own address; link it so pages don't flash unstyled. */
const stylexDevCss: Plugin = {
  name: 'stylex-dev-css',
  apply: 'serve',
  transformIndexHtml: () => [
    { tag: 'link', attrs: { rel: 'stylesheet', href: '/virtual:stylex.css' }, injectTo: 'head' },
  ],
}

/** Puts a compressed copy next to each built file, which the server sends instead. The compilers are too big to compress for each request. */
const compressed: Plugin = {
  name: 'compressed',
  apply: 'build',
  async closeBundle() {
    const dir = `${import.meta.dirname}/dist/assets`
    const files = (await readdir(dir)).filter((name) => /\.(js|css|wasm)$/.test(name))
    await Promise.all(
      files.map(async (name) => {
        const content = await readFile(`${dir}/${name}`)
        // The best quality, 11, takes ten times as long to save another tenth.
        const params = { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: content.length }
        await writeFile(`${dir}/${name}.br`, await promisify(brotliCompress)(content, { params }))
      }),
    )
  },
}

export default defineConfig({
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    stylex.vite({
      useCSSLayers: true,
      unstable_moduleResolution: { type: 'commonJS', rootDir: import.meta.dirname },
      aliases: { '@/*': [`${import.meta.dirname}/src/*`] },
    }),
    stylexDevCss,
    react(),
    tailwindcss(),
    compressed,
  ],
  resolve: { alias: { '@': new URL('./src', import.meta.url).pathname } },
  server: {
    port: 5173,
    proxy: { '/api': { target: server, ws: true }, '/auth': server },
  },
})
