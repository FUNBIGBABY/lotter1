import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  define: { 'import.meta.env.SHICAI_REPLAY': 'false' },
  build: mode === 'guest' ? {
    outDir: 'dist-guest',
    rollupOptions: { input: {
      index: fileURLToPath(new URL('./index.html', import.meta.url)),
      readonly: fileURLToPath(new URL('./readonly.html', import.meta.url)),
    } },
  } : mode === 'live' ? {
    outDir: 'dist-live',
  } : mode === 'conversation' || mode === 'personal' ? {
    // Keep a running L02 temporary profile available as a migration source.
    outDir: mode === 'personal' ? 'dist-personal-db' : 'dist-conversation',
  } : {
    // A file:// preview must contain the dynamically selected sample in its only script.
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
  server: {
    proxy: {
      '^/api/v1/(state|draws)(\\?|$)': 'http://127.0.0.1:8010',
      ...(mode === 'development' && {
        '^/api/v1/replay/[0-9]+/(history|reveal)(\\?|$)': 'http://127.0.0.1:8010',
      }),
    },
    fs: {
      allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../fixtures', import.meta.url))],
    },
  },
  test: { include: ['src/**/*.test.ts', '../fixtures/**/*.test.ts'] },
}))
