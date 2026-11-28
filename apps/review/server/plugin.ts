import { dirname } from 'node:path'
import type { Plugin } from 'vite'
import { createMiddleware } from './http.ts'
import { createMedia } from './media.ts'
import { defaultDbPath, openStore } from './store.ts'

export function reviewApi(): Plugin {
  return {
    name: 'yatb-review-api',
    configureServer(server) {
      const root = dirname(defaultDbPath())
      const store = openStore()
      server.middlewares.use(createMiddleware(store, createMedia(root), root))
      server.httpServer?.on('close', () => store.close())
    },
  }
}
