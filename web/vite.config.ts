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
  ],
  resolve: { alias: { '@': new URL('./src', import.meta.url).pathname } },
  server: {
    port: 5173,
    proxy: { '/api': { target: server, ws: true }, '/auth': server },
  },
})
