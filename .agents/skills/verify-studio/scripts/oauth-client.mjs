import { createHash, randomBytes } from 'node:crypto'

export const MCP_SCOPES = ['posts:read', 'posts:mark_posted', 'videos:read', 'videos:write']

export function b64url(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

export function pkce() {
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

export async function registerClient(origin, clientName, redirectUri) {
  const response = await fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  })
  const body = await response.json()
  if (response.status !== 201) throw new Error(`DCR returned ${response.status}: ${JSON.stringify(body)}`)
  return body
}

export function authorizeUrl(origin, { clientId, redirectUri, scopes, challenge, resource }) {
  const url = new URL(`${origin}/authorize`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', scopes.join(' '))
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('resource', resource)
  url.searchParams.set('state', 'verify')
  return url
}

export async function completeToken(origin, { clientId, redirectUri, code, verifier, resource }) {
  const response = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
      resource,
    }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`token returned ${response.status}: ${JSON.stringify(body)}`)
  return body
}

export async function mintMcpAccessToken(origin, cookie, {
  clientName,
  scopes,
  redirectUri = 'http://127.0.0.1/callback',
}) {
  const resource = `${origin}/mcp`
  const { verifier, challenge } = pkce()
  const client = await registerClient(origin, clientName, redirectUri)
  const authorize = authorizeUrl(origin, {
    clientId: client.client_id,
    redirectUri,
    scopes,
    challenge,
    resource,
  })
  const consented = await consentAndCode(origin, cookie, authorize, { scopes })
  if (consented.error || !consented.code) {
    throw new Error(`authorization failed: ${consented.error ?? 'missing code'}`)
  }
  const token = await completeToken(origin, {
    clientId: client.client_id,
    redirectUri,
    code: consented.code,
    verifier,
    resource,
  })
  return { ...token, client, html: consented.html }
}

function cookieHeader(base, response) {
  const extras = []
  const getSetCookie = response.headers.getSetCookie?.bind(response.headers)
  const listed = getSetCookie ? getSetCookie() : []
  if (listed.length === 0) {
    const single = response.headers.get('set-cookie')
    if (single) listed.push(single)
  }
  for (const entry of listed) extras.push(entry.split(';', 1)[0])
  return [base, ...extras].filter(Boolean).join('; ')
}

export async function consentAndCode(origin, cookie, authorize, { scopes, deny = false }) {
  const page = await fetch(authorize, { headers: { Cookie: cookie }, redirect: 'manual' })
  if (page.status === 302) {
    throw new Error(`authorize redirected to ${page.headers.get('location')} instead of consent`)
  }
  if (!page.ok) throw new Error(`consent page returned ${page.status}`)
  const html = await page.text()
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1]
  if (!handle) throw new Error('consent page missing handle')
  const headers = {
    Cookie: cookieHeader(cookie, page),
    Origin: origin,
    'Content-Type': 'application/x-www-form-urlencoded',
  }
  const body = new URLSearchParams({ handle, decision: deny ? 'deny' : 'approve' })
  if (!deny) for (const scope of scopes) body.append('scope', scope)
  const submitted = await fetch(`${origin}/authorize`, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
  })
  const location = submitted.headers.get('location')
  if (submitted.status !== 302 || !location) {
    throw new Error(`consent POST returned ${submitted.status} ${await submitted.text()}`)
  }
  const redirected = new URL(location)
  return { html, location, code: redirected.searchParams.get('code'), error: redirected.searchParams.get('error') }
}
