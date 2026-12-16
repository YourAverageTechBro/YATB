#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { toJSONAsync } from 'seroval'
import {
  MCP_SCOPES,
  authorizeUrl,
  consentAndCode,
  mintMcpAccessToken,
  pkce,
  registerClient,
} from './oauth-client.mjs'

const origin = process.env.STUDIO_URL ?? 'http://localhost:3001'
const email = process.env.STUDIO_TEST_EMAIL ?? 'mcp-oauth-proof@youraveragetechbro.com'
const password = process.env.STUDIO_TEST_PASSWORD ?? 'McpOAuth-pass-32-characters!!'
const evidenceDir = process.env.STUDIO_MCP_EVIDENCE ?? resolve('artifacts/studio/mcp-oauth-local')
mkdirSync(evidenceDir, { recursive: true })

function assert(ok, message) { if (!ok) throw new Error(message) }

function sqliteFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite'))
    .map((entry) => resolve(entry.parentPath, entry.name))
}

function studioDb() {
  const state = resolve('apps/studio/.wrangler/state')
  for (const file of sqliteFiles(state)) {
    const candidate = new DatabaseSync(file)
    const table = candidate.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user'").get()
    if (table) return candidate
    candidate.close()
  }
  throw new Error('Local Studio D1 database was not found')
}

async function withClient(bearer, fn) {
  const client = new Client({ name: 'verify-mcp-oauth', version: '0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    authProvider: { token: async () => bearer },
  })
  await client.connect(transport)
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}

function parseTool(result) {
  const text = result.content?.find((part) => part.type === 'text')?.text
  if (!text) throw new Error('Tool result had no text')
  return { isError: result.isError === true, body: JSON.parse(text) }
}

const db = studioDb()
if (!db.prepare('SELECT 1 FROM allowed_email WHERE email = ?').get(email)) {
  db.prepare('INSERT INTO allowed_email (email) VALUES (?)').run(email)
}

const preexisting = Boolean(db.prepare('SELECT 1 FROM user WHERE email = ?').get(email))
if (!preexisting) {
  const signup = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'MCP OAuth proof', email, password }),
  })
  assert(signup.ok, `Signup returned ${signup.status}`)
  const delivery = db.prepare('SELECT body FROM email_outbox WHERE recipient = ? ORDER BY id DESC LIMIT 1').get(email)
  const verifyUrl = delivery?.body.match(/https?:\/\/\S+/)?.[0]
  assert(verifyUrl, 'Verification link was not captured')
  const verification = await fetch(verifyUrl, { redirect: 'manual' })
  assert(verification.status >= 200 && verification.status < 400, `Verification returned ${verification.status}`)
}

const login = await fetch(`${origin}/api/auth/sign-in/email`, {
  method: 'POST',
  headers: { Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
})
assert(login.ok, `Sign-in returned ${login.status}`)
const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
assert(cookie, 'Sign-in returned no cookie')

const challenge = await fetch(`${origin}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'proof', version: '0' } },
  }),
})
assert(challenge.status === 401, `unauthenticated /mcp returned ${challenge.status}`)
const www = challenge.headers.get('www-authenticate') ?? ''
assert(/resource_metadata/.test(www), `missing resource_metadata in ${www}`)

const yst = await fetch(`${origin}/mcp`, {
  method: 'POST',
  headers: {
    authorization: `Bearer yst_${'ab'.repeat(32)}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  },
  body: '{}',
})
assert(yst.status === 401, `yst_ token returned ${yst.status}`)

const prm = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)
assert(prm.ok, `PRM returned ${prm.status}`)
const prmBody = await prm.json()
const as = await fetch(`${origin}/.well-known/oauth-authorization-server`)
assert(as.ok, `AS metadata returned ${as.status}`)
const asBody = await as.json()
assert(asBody.registration_endpoint, 'AS metadata missing registration_endpoint')
assert(asBody.code_challenge_methods_supported?.includes('S256'), 'AS metadata missing S256')

const redirectUri = 'http://127.0.0.1/callback'
const resource = `${origin}/mcp`
const denyPkce = pkce()
const denyClient = await registerClient(origin, 'Verify Deny Client', redirectUri)
const denied = await consentAndCode(origin, cookie, authorizeUrl(origin, {
  clientId: denyClient.client_id,
  redirectUri,
  scopes: MCP_SCOPES,
  challenge: denyPkce.challenge,
  resource,
}), { deny: true })
assert(denied.error === 'access_denied', `expected access_denied, got ${denied.error}`)

const write = await mintMcpAccessToken(origin, cookie, {
  clientName: 'Verify Write Client',
  scopes: MCP_SCOPES,
})
assert(write.access_token, 'missing access token')
assert(write.html.includes('checked'), 'consent scopes were not checked by default')
assert(write.html.includes('Verify Write Client'), 'consent missing client name')
assert(write.html.includes('127.0.0.1'), 'consent missing redirect host')

const read = await mintMcpAccessToken(origin, cookie, {
  clientName: 'Verify Read Client',
  scopes: ['posts:read', 'videos:read'],
})

const tools = await withClient(write.access_token, (client) => client.listTools())
const names = tools.tools.map((tool) => tool.name).sort()
assert(names.includes('list_posts'), `tools/list missing list_posts: ${names.join(',')}`)

const listed = parseTool(await withClient(write.access_token, (client) => client.callTool({
  name: 'list_posts',
  arguments: {},
})))
assert(!listed.isError, `list_posts failed: ${JSON.stringify(listed.body)}`)

const deniedMark = parseTool(await withClient(read.access_token, (client) => client.callTool({
  name: 'mark_posted',
  arguments: { id: '1b0e913b-645c-4306-a71d-78115390b46d', platform: 'x', post_ids: ['nope'] },
})))
assert(deniedMark.isError, 'read-only grant was allowed to mark_posted')
assert(String(deniedMark.body.error ?? '').includes('posts:mark_posted'), JSON.stringify(deniedMark.body))

const settings = await fetch(`${origin}/settings`, { headers: { Cookie: cookie } })
assert(settings.ok, `/settings returned ${settings.status}`)
const settingsHtml = await settings.text()
assert(/Connected apps/i.test(settingsHtml) || /Verify Write Client/.test(settingsHtml), 'Settings missing connected apps')
const grantId = settingsHtml.match(/Verify Write Client[\s\S]*?data-grant-id="([^"]+)"/)?.[1]
assert(grantId, 'Settings missing grant id for Verify Write Client')

const manifest = await fetch(`${origin}/src/server/mcp-oauth.functions.ts?tss-serverfn-split`)
const manifestText = await manifest.text()
assert(manifest.ok, `Connected-app function manifest returned ${manifest.status}: ${manifestText.slice(0, 300)}`)
const fnIds = Object.fromEntries([...manifestText.matchAll(/id: "([^"]+)",\n\s*name: "([^"]+)"/g)].map((match) => [match[2], match[1]]))
assert(fnIds.revokeConnectedApp, 'revokeConnectedApp server function id missing')

const revoked = await fetch(`${origin}/_serverFn/${fnIds.revokeConnectedApp}`, {
  method: 'POST',
  headers: {
    Origin: origin,
    Cookie: cookie,
    'Content-Type': 'application/json',
    'x-tsr-serverfn': 'true',
  },
  body: JSON.stringify(await toJSONAsync({ data: grantId })),
})
assert(revoked.ok, `revokeConnectedApp returned ${revoked.status} ${await revoked.text()}`)
const after = await fetch(`${origin}/mcp`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${write.access_token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'proof', version: '0' } },
  }),
})
assert(after.status === 401, `revoked token returned ${after.status}`)

const evidence = {
  unauthorized: challenge.status,
  wwwAuthenticate: www,
  ystRejected: yst.status,
  prmResource: prmBody.resource,
  registrationEndpoint: asBody.registration_endpoint,
  denyError: denied.error,
  tools: names,
  listCount: Array.isArray(listed.body) ? listed.body.length : 0,
  scopeFailure: deniedMark.body,
  settingsHasConnectedApps: /Connected apps/i.test(settingsHtml) || /Verify Write Client/.test(settingsHtml),
}
writeFileSync(resolve(evidenceDir, 'mcp-oauth.json'), JSON.stringify(evidence, null, 2))
writeFileSync(resolve(evidenceDir, 'consent.html'), write.html)
console.log(JSON.stringify(evidence, null, 2))
console.log(`Studio MCP OAuth passed at ${origin}/mcp`)
