import { MCP_SCOPES, type McpScope } from '#/domain/mcp-tokens'

export type McpConsentDetails = Readonly<{
  clientName: string
  clientDomain?: string
  redirectHost: string
  redirectIsLoopback: boolean
  scope: readonly string[]
}>

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function consentScopes(requested: readonly string[]): readonly McpScope[] {
  const known = requested.filter((scope): scope is McpScope => (
    (MCP_SCOPES as readonly string[]).includes(scope)
  ))
  return known.length > 0 ? known : MCP_SCOPES
}

export function consentPageHtml(details: McpConsentDetails, handle: string): string {
  const name = escapeHtml(details.clientName)
  const host = escapeHtml(details.redirectHost)
  const originNote = details.clientDomain
    ? `Published by ${escapeHtml(details.clientDomain)}.`
    : 'This app registered itself; its name is not verified.'
  const loopback = details.redirectIsLoopback
    ? '<p role="status">This sends access to an app on your computer. Continue only if you just started signing in from it.</p>'
    : ''
  const boxes = consentScopes(details.scope).map((scope) => (
    `<label><input type="checkbox" name="scope" value="${escapeHtml(scope)}" checked /> ${escapeHtml(scope)}</label>`
  )).join('')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ${name}</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 36rem; margin: 3rem auto; padding: 0 1.25rem; color: #111; }
    label { display: flex; gap: .5rem; align-items: center; margin: .4rem 0; }
    .actions { display: flex; gap: .75rem; margin-top: 1.25rem; }
    button { padding: .5rem .9rem; }
  </style>
</head>
<body>
  <p class="eyebrow">YATB Studio</p>
  <h1>Authorize ${name}</h1>
  <p>${originNote} Access will be sent to <strong>${host}</strong>.</p>
  ${loopback}
  <form method="post" action="/authorize">
    <input type="hidden" name="handle" value="${escapeHtml(handle)}" />
    <fieldset>
      <legend>Scopes</legend>
      ${boxes}
    </fieldset>
    <div class="actions">
      <button type="submit" name="decision" value="approve">Allow</button>
      <button type="submit" name="decision" value="deny">Deny</button>
    </div>
  </form>
</body>
</html>`
}
