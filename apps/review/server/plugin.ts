import { dirname } from 'node:path'
import type { Plugin } from 'vite'
import { createMiddleware, warmUp } from './http.ts'
import { createMedia } from './media.ts'
import { defaultDbPath, openStore } from './store.ts'

export function reviewApi(): Plugin {
  return {
    name: 'yatb-review-api',
    configureServer(server) {
      const root = dirname(defaultDbPath())
      const store = openStore()
      const media = createMedia(root)
      server.middlewares.use(createMiddleware(store, media, root))
      warmUp(store, media)
      server.httpServer?.on('close', () => store.close())
    },
  }
}
