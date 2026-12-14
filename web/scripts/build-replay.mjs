import { build } from 'vite'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--outDir' || !args[1])) {
  throw new Error('用法 build-replay.mjs [--outDir 输出目录]')
}

// Keep every guest-mode restriction. Inline the replay code so the HTML names
// every asset the release switch must verify before exposing the new entry.
await build({
  mode: 'guest',
  define: { 'import.meta.env.SHICAI_REPLAY': 'true' },
  build: {
    outDir: args[1] ?? 'dist-replay',
    rollupOptions: { input: 'index.html', output: { inlineDynamicImports: true } },
  },
})
