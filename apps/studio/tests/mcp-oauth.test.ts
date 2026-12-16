import { describe, expect, it } from 'vitest'
import { consentPageHtml } from '../src/server/mcp-consent'

describe('MCP OAuth consent HTML', () => {
  it('shows the client name, redirect host, and requested scopes checked', () => {
    const html = consentPageHtml({
      clientName: 'Inspector <script>',
      redirectHost: '127.0.0.1',
      redirectIsLoopback: true,
      scope: ['posts:read', 'videos:write'],
    }, 'handle-1')
    expect(html).toContain('Authorize Inspector &#60;script&#62;')
    expect(html).toContain('127.0.0.1')
    expect(html).toContain('value="posts:read" checked')
    expect(html).toContain('value="videos:write" checked')
    expect(html).toContain('name="decision" value="deny"')
    expect(html).toContain('app on your computer')
  })
})
