import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  getOAuthApi,
  type OAuthHelpers,
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { env } from 'cloudflare:workers'
import handler from '@tanstack/react-start/server-entry'
import { MCP_SCOPES, parseMcpScopes, type ConnectedMcpApp } from '#/domain/mcp-tokens'
import { getStudioSessionFrom } from './auth.server'
import { consentPageHtml } from './mcp-consent'
import { handleStudioMcp } from './mcp.server'

const LAST_USED_PREFIX = 'studio:last-used:'

export function studioIssuer(origin: string): string {
  return new URL(origin).origin
}

export function mcpResourceUrl(origin: string): string {
  return `${studioIssuer(origin)}/mcp`
}

const providers = new Map<string, OAuthProvider<Cloudflare.Env>>()

export function studioOAuthOptions(origin: string): OAuthProviderOptions<Cloudflare.Env> {
  const issuer = studioIssuer(origin)
  const resource = mcpResourceUrl(origin)
  return {
    apiRoute: '/mcp',
    apiHandler: {
      fetch(request, env, ctx) {
        return handleMcpApi(request, env, ctx as OAuthResourceContext<{ userId: string }>)
      },
    },
    defaultHandler: {
      fetch(request, env) {
        if (new URL(request.url).pathname === '/authorize') return handleAuthorize(request, env)
        return handler.fetch(request)
      },
    },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [...MCP_SCOPES],
    allowPrivateUseRedirectUris: true,
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      resource_name: 'YATB Studio MCP',
    },
  }
}

export function studioOAuth(env: Cloudflare.Env): OAuthProvider<Cloudflare.Env> {
  const origin = studioIssuer(env.APP_ORIGIN)
  const cached = providers.get(origin)
  if (cached) return cached
  const created = new OAuthProvider(studioOAuthOptions(env.APP_ORIGIN))
  providers.set(origin, created)
  return created
}

export function studioOAuthApi(env: Cloudflare.Env): OAuthHelpers {
  return getOAuthApi(studioOAuthOptions(env.APP_ORIGIN), env)
}

function loginLocation(request: Request): string {
  const url = new URL(request.url)
  return `/?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function oauthErrorPage(message: string, status = 400): Response {
  return new Response(escapeHtml(message), {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store, max-age=0' },
  })
}

export async function handleAuthorize(request: Request, env: Cloudflare.Env): Promise<Response> {
  const session = await getStudioSessionFrom(request.headers)
  if (!session) {
    return new Response(null, { status: 302, headers: { Location: loginLocation(request), 'Cache-Control': 'private, no-store, max-age=0' } })
  }
  const oauth = studioOAuthApi(env)
  try {
    if (request.method === 'POST') {
      const form = await request.formData()
      const handle = String(form.get('handle') ?? '')
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle)
        return new Response(null, { status: 302, headers: denied.headers })
      }
      const ticked = form.getAll('scope').map(String)
      if (ticked.length < 1) return oauthErrorPage('Choose at least one scope.')
      const scope = [...parseMcpScopes(ticked)]
      const approved = await oauth.approveConsent(request, handle, { scope })
      const details = await oauth.describeConsent(approved.request)
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: session.user.id,
        metadata: { clientName: details.clientName, redirectHost: details.redirectHost },
        scope: approved.request.scope,
        props: { userId: session.user.id },
      })
      approved.headers.set('Location', redirectTo)
      return new Response(null, { status: 302, headers: approved.headers })
    }
    const parsed = await oauth.parseAuthRequest(request)
    const details = await oauth.describeConsent(parsed)
    const consent = await oauth.beginConsent(parsed)
    consent.headers.set('Content-Type', 'text/html; charset=utf-8')
    consent.headers.set('Cache-Control', 'private, no-store, max-age=0')
    return new Response(consentPageHtml(details, consent.handle), { headers: consent.headers })
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302)
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.'
      return oauthErrorPage(message)
    }
    throw error
  }
}

async function handleMcpApi(
  request: Request,
  env: Cloudflare.Env,
  ctx: OAuthResourceContext<{ userId: string }>,
): Promise<Response> {
  const authInfo: AuthInfo = {
    token: ctx.auth.token,
    clientId: ctx.auth.clientId ?? 'unknown',
    scopes: ctx.auth.scope,
    extra: { userId: typeof ctx.props?.userId === 'string' ? ctx.props.userId : ctx.auth.userId ?? '' },
  }
  ctx.waitUntil(markGrantUsed(env, ctx.auth.token))
  return handleStudioMcp(request, authInfo)
}

async function markGrantUsed(env: Cloudflare.Env, token: string): Promise<void> {
  const summary = await studioOAuthApi(env).unwrapToken(token)
  if (!summary) return
  await env.OAUTH_KV.put(`${LAST_USED_PREFIX}${summary.grantId}`, String(Date.now()))
}

export async function listConnectedApps(userId: string): Promise<readonly ConnectedMcpApp[]> {
  const oauth = studioOAuthApi(env as Cloudflare.Env)
  const grants = await oauth.listUserGrants(userId, { limit: 100 })
  return Promise.all(grants.items.map(async (grant) => {
    const lastUsed = await (env as Cloudflare.Env).OAUTH_KV.get(`${LAST_USED_PREFIX}${grant.id}`)
    const metadata = grant.metadata && typeof grant.metadata === 'object'
      ? grant.metadata as { clientName?: unknown; redirectHost?: unknown }
      : {}
    const redirectHost = typeof metadata.redirectHost === 'string'
      ? metadata.redirectHost
      : grant.redirectUri
        ? new URL(grant.redirectUri).host
        : 'unknown'
    const clientName = typeof metadata.clientName === 'string' ? metadata.clientName : grant.clientId
    const scopes = MCP_SCOPES.filter((scope) => grant.scope.includes(scope))
    const createdAt = grant.createdAt < 1_000_000_000_000 ? grant.createdAt * 1000 : grant.createdAt
    return {
      id: grant.id,
      clientName,
      redirectHost,
      scopes,
      createdAt,
      lastUsedAt: lastUsed ? Number(lastUsed) : null,
    }
  }))
}

export async function revokeConnectedApp(userId: string, grantId: string): Promise<void> {
  const bindings = env as Cloudflare.Env
  await studioOAuthApi(bindings).revokeGrant(grantId, userId)
  await bindings.OAUTH_KV.delete(`${LAST_USED_PREFIX}${grantId}`)
}
