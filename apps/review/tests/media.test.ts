import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMiddleware } from '../server/http.ts'
import { createMedia } from '../server/media.ts'
import { openStore } from '../server/store.ts'

let server: Server
let base: string
let draftId: string
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'review-media-'))
  writeFileSync(join(dir, 'clip.mp4'), '0123456789')
  const store = openStore(join(dir, 'review.db'))
  draftId = store.postDraft({ slug: 'clip', file: join(dir, 'clip.mp4') }).draft.id
  const middleware = createMiddleware(store, createMedia(dir), dir)
  server = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())

describe('GET /media/:draftId', () => {
  it('serves a byte range as 206', async () => {
    const response = await fetch(`${base}/media/${draftId}`, { headers: { range: 'bytes=2-5' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(await response.text()).toBe('2345')
  })

  it('serves the whole file as 200 without Range', async () => {
    const response = await fetch(`${base}/media/${draftId}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(await response.text()).toBe('0123456789')
  })

  it('supports open-ended and suffix ranges', async () => {
    expect(await (await fetch(`${base}/media/${draftId}`, { headers: { range: 'bytes=7-' } })).text()).toBe('789')
    expect(await (await fetch(`${base}/media/${draftId}`, { headers: { range: 'bytes=-3' } })).text()).toBe('789')
  })

  it('answers 416 when the range starts past the end', async () => {
    const response = await fetch(`${base}/media/${draftId}`, { headers: { range: 'bytes=50-60' } })
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */10')
  })

  it('answers 404 for an unknown draft', async () => {
    expect((await fetch(`${base}/media/nope`)).status).toBe(404)
  })
})

describe('JSON API', () => {
  it('lets Thomas comment and reopen, and rejects an illegal transition', async () => {
    const json = { 'content-type': 'application/json' }
    const created = await fetch(`${base}/api/drafts/${draftId}/comments`, { method: 'POST', headers: json, body: JSON.stringify({ anchor: { kind: 'point', atMs: 500 }, body: ' fix ' }) })
    expect(created.status).toBe(201)
    const comment = await created.json()
    expect(comment).toMatchObject({ author: 'thomas', body: 'fix', status: 'open' })

    const resolved = await fetch(`${base}/api/comments/${comment.id}/status`, { method: 'POST', headers: json, body: JSON.stringify({ status: 'resolved' }) })
    expect(resolved.status).toBe(200)
    const bad = await fetch(`${base}/api/comments/${comment.id}/status`, { method: 'POST', headers: json, body: JSON.stringify({ status: 'addressed' }) })
    expect(bad.status).toBe(409)
    const crossSite = await fetch(`${base}/api/drafts/${draftId}/comments`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    expect(crossSite.status).toBe(415)
    const list = await (await fetch(`${base}/api/projects`)).json()
    expect(list[0]).toMatchObject({ slug: 'clip', latestVersion: 1, openCount: 0 })
  })
})

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()

describe('POST /api/projects', () => {
  const create = (body: unknown) => fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  it.skipIf(!hasFfmpeg)('starts a project from one recording, named after the file unless titled', async () => {
    const file = join(dir, 'Building_Glendy ep 1.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64', file])
    const created = await create({ file, title: '' })
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({ slug: 'building-glendy-ep-1' })
    const project = await (await fetch(`${base}/api/projects/building-glendy-ep-1`)).json()
    expect(project.project.title).toBe('Building_Glendy ep 1')
    expect(project.sources).toMatchObject([{ filePath: file, label: 'Main take', kind: 'video' }])
    expect(project.drafts).toEqual([])

    const reopened = await create({ file })
    expect(reopened.status).toBe(200)
    expect(await reopened.json()).toEqual({ slug: 'building-glendy-ep-1' })
    const other = join(dir, 'other.mp4')
    copyFileSync(file, other)
    const clash = await create({ file: other, title: 'building glendy EP 1' })
    expect(clash.status).toBe(409)
    expect((await clash.json()).error).toMatch(/already exists/)
  })

  it('refuses a relative path, a missing file, and a file that is not media', async () => {
    expect((await create({ file: 'clip.mp4' })).status).toBe(400)
    expect((await create({ file: join(dir, 'nope.mp4') })).status).toBe(400)
    expect((await create({ file: join(dir, 'clip.mp4') })).status).toBe(422)
    expect((await (await fetch(`${base}/api/projects`)).json()).map((p: { slug: string }) => p.slug)).not.toContain('clip-2')
  })
})
