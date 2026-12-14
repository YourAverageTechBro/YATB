import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from '../server/cli.ts'
import { createMiddleware } from '../server/http.ts'
import { createMedia } from '../server/media.ts'
import { openStore, type Store } from '../server/store.ts'

let server: Server
let base: string
let dir: string
let store: Store
let draftId: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'review-attach-'))
  writeFileSync(join(dir, 'cut.mp4'), 'video')
  store = openStore(join(dir, 'review.db'))
  draftId = store.postDraft({ slug: 'demo', file: join(dir, 'cut.mp4') }).draft.id
  const middleware = createMiddleware(store, createMedia(dir), dir)
  server = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close(); store.close() })

const comment = (body: string, parentId?: string) =>
  store.addComment({ draftId, parentId, anchor: { kind: 'point', atMs: 53_200 }, body, author: 'thomas' })
const attach = (commentId: string, name: string, bytes: string) =>
  fetch(`${base}/api/comments/${commentId}/attachments`, { method: 'POST', headers: { 'x-filename': encodeURIComponent(name) }, body: bytes })

describe('comment attachments', () => {
  it('stores a PDF, serves it back with its type, and lists its path in the feedback Claude reads', async () => {
    const root = comment('see the brand guide')
    const response = await attach(root.id, 'brand guide.pdf', '%PDF-1.7 test')
    expect(response.status).toBe(201)
    const file = await response.json() as { id: string; filePath: string; sizeBytes: number }
    expect(file.sizeBytes).toBe(13)

    const served = await fetch(`${base}/media/attachment/${file.id}`)
    expect(served.headers.get('content-type')).toBe('application/pdf')
    expect(await served.text()).toBe('%PDF-1.7 test')

    const feedback = runCli(['feedback', 'demo'], { store, media: createMedia(dir), baseUrl: base, cwd: dir })
    expect(feedback).toContain(`attached pdf: brand guide.pdf (13 B) ${file.filePath}`)
    const json = JSON.parse(runCli(['feedback', 'demo', '--json'], { store, media: createMedia(dir), baseUrl: base, cwd: dir }))
    expect(json.drafts[0].threads.find((t: { id: string }) => t.id === root.id).attachments[0]).toMatchObject({ kind: 'pdf', filePath: file.filePath })
  })

  it('refuses file types other than PDFs, photos, and videos, and keeps nothing on disk', async () => {
    const root = comment('page')
    const response = await attach(root.id, 'page.html', '<script>alert(1)</script>')
    expect(response.status).toBe(415)
    expect(store.getProject('demo').attachments.some((a) => a.commentId === root.id)).toBe(false)
  })

  it('deletes the copied files of a thread and its replies with the thread', async () => {
    const root = comment('two refs')
    const reply = comment('one more', root.id)
    const photo = await (await attach(root.id, 'frame.png', 'png')).json() as { filePath: string }
    const clip = await (await attach(reply.id, 'ref.mov', 'mov')).json() as { filePath: string }
    expect(existsSync(photo.filePath) && existsSync(clip.filePath)).toBe(true)

    await fetch(`${base}/api/comments/${root.id}`, { method: 'DELETE' })
    expect(existsSync(photo.filePath) || existsSync(clip.filePath)).toBe(false)
  })
})
