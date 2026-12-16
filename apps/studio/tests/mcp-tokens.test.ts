import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { applyPosted } from '../src/domain/mcp-posts'
import {
  isMcpScope,
  parseMcpGrantId,
  parseMcpScopes,
  sha256Hex,
  signMcpMedia,
  verifyMcpMediaMac,
} from '../src/domain/mcp-tokens'
import { getPost, markPosted, type PostDraft } from '../src/domain/posts'

const ids = {
  draft: '1b0e913b-645c-4306-a71d-78115390b46d',
  post: '28a2b4a2-1ee2-44d8-8e3a-0c2dbd5b2d27',
  post2: '3879b960-ec74-4c13-b823-c6d32cb15b7d',
  user: '6c04e985-3580-4ea9-9c4e-5af7d30ca441',
} as const

function draft(): PostDraft {
  return getPost({
    draft: {
      id: ids.draft,
      target: 'both',
      x_premium: 0,
      status: 'draft',
      revision: 1,
      updated_by_user_id: ids.user,
      created_at: 1,
      updated_at: 1,
    },
    posts: [
      { id: ids.post, position: 0, body: 'First line of the thread' },
      { id: ids.post2, position: 1, body: 'Second' },
    ],
    media: [],
    publications: [],
  })
}

describe('MCP scope parsing', () => {
  it('keeps named scopes and rejects an empty list', () => {
    expect(parseMcpScopes(['posts:mark_posted', 'posts:read', 'posts:read'])).toEqual(['posts:read', 'posts:mark_posted'])
    expect(parseMcpScopes(['videos:write', 'videos:read'])).toEqual(['videos:read', 'videos:write'])
    expect(isMcpScope(['posts:read'], 'posts:mark_posted')).toBe(false)
    expect(isMcpScope(['videos:read'], 'videos:write')).toBe(false)
    expect(() => parseMcpScopes([])).toThrow(/at least one scope/)
    expect(() => parseMcpScopes(['posts:read', 'videos:admin'])).toThrow(/scope is invalid/)
    expect(parseMcpGrantId('grant_abc-1')).toBe('grant_abc-1')
    expect(() => parseMcpGrantId('../x')).toThrow(/Grant id/)
  })

  it('accepts a 15 minute media mac and rejects an expired one', async () => {
    const now = 1_700_000_000_000
    const exp = now + 15 * 60 * 1000
    const mac = await signMcpMedia('secret', ids.post, exp)
    expect(await verifyMcpMediaMac('secret', ids.post, exp, mac, now)).toBe(true)
    expect(await verifyMcpMediaMac('secret', ids.post, exp, mac, exp + 1)).toBe(false)
    expect(await sha256Hex('x')).toHaveLength(64)
  })
})

describe('applyPosted', () => {
  it('keeps a draft until every target is posted, then marks posted', () => {
    const first = applyPosted(draft(), 'x', ['aa', 'bb'], 10)
    expect(first.kind).toBe('ok')
    if (first.kind !== 'ok') return
    expect(first.draft.status).toBe('draft')
    const done = applyPosted(first.draft, 'threads', ['cc', 'dd'], 11, [
      'https://www.threads.net/t/cc',
      'https://www.threads.net/t/dd',
    ])
    expect(done.kind).toBe('ok')
    if (done.kind !== 'ok') return
    expect(done.draft.status).toBe('posted')
    expect(done.draft.publications.find((row) => row.platform === 'threads')?.urls).toEqual([
      'https://www.threads.net/t/cc',
      'https://www.threads.net/t/dd',
    ])
  })

  it('is idempotent for the same posted ids', () => {
    const ready = { ...draft(), status: 'ready' as const }
    const once = applyPosted(ready, 'x', ['aa', 'bb'], 10)
    expect(once.kind).toBe('ok')
    if (once.kind !== 'ok') return
    const twice = applyPosted(once.draft, 'x', ['aa', 'bb'], 99)
    expect(twice).toEqual(once)
    expect(markPosted(once.draft, 'x', ['zz', 'yy'], 12).kind).toBe('invalid')
  })
})

describe('0018_drop_mcp_access_tokens.sql', () => {
  it('drops the hashed yst_ token table', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0001_auth.sql'), 'utf8'))
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0015_mcp_access_tokens.sql'), 'utf8'))
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0018_drop_mcp_access_tokens.sql'), 'utf8'))
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mcp_access_token'").get()
    expect(row).toBeUndefined()
  })
})
