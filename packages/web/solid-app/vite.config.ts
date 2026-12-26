import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'

const apiTarget = process.env.NYX_API_TARGET ?? 'http://127.0.0.1:3080'

export default defineConfig({
  base: process.env.NYX_SOLID_BASE ?? '/next/',
  plugins: [solid()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': apiTarget,
      '/icon.svg': apiTarget,
    },
  },
})
