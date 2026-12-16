export const MCP_SCOPES = ['posts:read', 'posts:mark_posted', 'videos:read', 'videos:write'] as const
export type McpScope = (typeof MCP_SCOPES)[number]

export const MCP_MEDIA_TTL_MS = 15 * 60 * 1000

const HASH_PATTERN = /^[0-9a-f]{64}$/
const GRANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/

function invalid(message: string): never {
  throw new Error(message)
}

export function parseMcpScope(value: unknown): McpScope {
  if (typeof value === 'string' && (MCP_SCOPES as readonly string[]).includes(value)) {
    return value as McpScope
  }
  invalid('Token scope is invalid.')
}

export function parseMcpScopes(value: unknown): readonly McpScope[] {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { invalid('Token scopes are invalid.') }
  }
  if (!Array.isArray(parsed) || parsed.length < 1) invalid('Choose at least one scope.')
  const scopes = [...new Set(parsed.map(parseMcpScope))]
  return MCP_SCOPES.filter((scope) => scopes.includes(scope))
}

export function parseMcpGrantId(value: unknown): string {
  if (typeof value !== 'string' || !GRANT_ID_PATTERN.test(value)) invalid('Grant id is invalid.')
  return value
}

export function isMcpScope(scopes: readonly McpScope[], needed: McpScope): boolean {
  return scopes.includes(needed)
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function sameHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return diff === 0
}

export async function signMcpMedia(secret: string, mediaId: string, exp: number): Promise<string> {
  return hmacHex(secret, `${mediaId}.${exp}`)
}

export async function verifyMcpMediaMac(
  secret: string,
  mediaId: string,
  exp: number,
  mac: string,
  now = Date.now(),
): Promise<boolean> {
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + MCP_MEDIA_TTL_MS + 60_000) return false
  if (!HASH_PATTERN.test(mac)) return false
  return sameHex(await signMcpMedia(secret, mediaId, exp), mac)
}

export type ConnectedMcpApp = Readonly<{
  id: string
  clientName: string
  redirectHost: string
  scopes: readonly McpScope[]
  createdAt: number
  lastUsedAt: number | null
}>
