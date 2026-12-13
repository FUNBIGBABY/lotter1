import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: { '^/api/v1/(state|draws)(\\?|$)': 'http://127.0.0.1:8010' },
    fs: {
      allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../fixtures', import.meta.url))],
    },
  },
  test: { include: ['src/**/*.test.ts', '../fixtures/**/*.test.ts'] },
})
