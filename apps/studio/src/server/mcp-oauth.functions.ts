import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader } from '@tanstack/react-start/server'
import { parseMcpGrantId } from '#/domain/mcp-tokens'

async function readSession() {
  const { PRIVATE_NO_STORE, requireStudioSession } = await import('./auth.server')
  setResponseHeader('Cache-Control', PRIVATE_NO_STORE)
  return requireStudioSession()
}

async function mutationSession() {
  const { requireStudioMutationOrigin } = await import('./auth.server')
  const session = await readSession()
  requireStudioMutationOrigin()
  return session
}

export const loadConnectedApps = createServerFn({ method: 'GET' }).handler(async () => {
  const session = await readSession()
  return (await import('./mcp-oauth')).listConnectedApps(session.user.id)
})

export const revokeConnectedApp = createServerFn({ method: 'POST' })
  .validator(parseMcpGrantId)
  .handler(async ({ data }) => {
    const session = await mutationSession()
    await (await import('./mcp-oauth')).revokeConnectedApp(session.user.id, data)
  })
