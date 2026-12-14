import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  build: mode === 'guest' ? {
    outDir: 'dist-guest',
    rollupOptions: { input: {
      index: fileURLToPath(new URL('./index.html', import.meta.url)),
      readonly: fileURLToPath(new URL('./readonly.html', import.meta.url)),
    } },
  } : {},
  server: {
    proxy: { '^/api/v1/(state|draws)(\\?|$)': 'http://127.0.0.1:8010' },
    fs: {
      allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../fixtures', import.meta.url))],
    },
  },
  test: { include: ['src/**/*.test.ts', '../fixtures/**/*.test.ts'] },
}))
