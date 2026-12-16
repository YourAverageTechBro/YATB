import { createFileRoute, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { Button } from '@yatb/ui/button'
import { Card } from '@yatb/ui/card'
import { type ConnectedMcpApp } from '#/domain/mcp-tokens'
import { loadConnectedApps, revokeConnectedApp } from '#/server/mcp-oauth.functions'

export const Route = createFileRoute('/_app/settings')({
  loader: () => loadConnectedApps(),
  component: SettingsPage,
})

function formatTime(value: number | null): string {
  if (value === null) return 'Never'
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(value) + ' UTC'
}

function SettingsPage() {
  const apps = Route.useLoaderData()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  async function revoke(app: ConnectedMcpApp) {
    setBusy(true)
    setMessage('')
    try {
      await revokeConnectedApp({ data: app.id })
      setMessage(`Revoked ${app.clientName}`)
      await router.invalidate()
    } catch { setMessage('Could not revoke the app.') }
    finally { setBusy(false) }
  }

  return <main className="workspace">
    <header className="workspace-header"><div><p className="eyebrow">Studio</p><h1>Settings</h1></div></header>
    <p className="library-intro">MCP clients sign in at /mcp with OAuth. Connected apps can be revoked here.</p>
    {message && <p className="form-message" role="status">{message}</p>}
    <h2>Connected apps</h2>
    <section className="mcp-token-list" aria-label="Connected apps">
      {apps.length === 0
        ? <p className="library-empty">No connected apps yet.</p>
        : apps.map((app) => (
          <Card key={app.id} className="mcp-token-card">
            <strong>{app.clientName}</strong>
            <small>Redirect host: {app.redirectHost}</small>
            <small>Scopes: {app.scopes.length > 0 ? app.scopes.join(', ') : 'None'}</small>
            <small>Created: {formatTime(app.createdAt)}</small>
            <small>Last used: {formatTime(app.lastUsedAt)}</small>
            <Button variant="ghost" size="sm" disabled={busy} data-grant-id={app.id} onClick={() => void revoke(app)}>Revoke</Button>
          </Card>
        ))}
    </section>
  </main>
}
