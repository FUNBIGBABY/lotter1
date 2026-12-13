import { createServer } from 'vite'
import type { FullConfig } from '@playwright/test'

export default async function startServer(config: FullConfig) {
  const url = new URL(config.projects[0].use.baseURL!)
  const server = await createServer({
    server: { host: url.hostname, port: Number(url.port), strictPort: true, hmr: false },
    logLevel: 'error',
  })
  await server.listen()
  return () => server.close()
}
