import { randomUUID } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname } from 'node:path'
import { ReviewError, parseStatus } from '../shared/domain.ts'
import { cutsOf, editedDurationMs, fullClip, parseClips, type ExportJob } from '../shared/edl.ts'
import { exportDir, type Media } from './media.ts'
import type { Store } from './store.ts'

type Context = Readonly<{ store: Store; media: Media; root: string; jobs: Map<string, ExportJob> }>

type Next = () => void
const MAX_JSON_BYTES = 64 * 1024
const MIME: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska' }

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring JSON blocks cross-site form posts, which cannot set this header without a CORS preflight.
  if (!req.headers['content-type']?.startsWith('application/json')) throw new ReviewError('content-type must be application/json', 415)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_JSON_BYTES) throw new ReviewError('request body too large', 413)
    chunks.push(chunk as Buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* falls through */ }
  throw new ReviewError('body must be a JSON object')
}

// Returns undefined for no/garbled Range (serve whole file) and null when unsatisfiable.
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!match || (match[1] === '' && match[2] === '')) return undefined
  let start: number
  let end: number
  if (match[1] === '') {
    start = Math.max(0, size - Number(match[2]))
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  return start >= size || start > end ? null : { start, end }
}

function serveMedia(store: Store, draftId: string, req: IncomingMessage, res: ServerResponse): void {
  // The path comes only from the DB row, never from the request.
  const draft = store.getDraft(draftId)
  let size = -1
  try { if (draft) size = statSync(draft.filePath).size } catch { /* missing file is a 404 */ }
  if (!draft || size < 0) return void sendJson(res, 404, { error: 'draft file not found' })

  const headers = { 'content-type': MIME[extname(draft.filePath).toLowerCase()] ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
  const range = parseRange(req.headers.range, size)
  if (range === null) return void res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end()
  const [status, start, end] = range ? [206, range.start, range.end] : [200, 0, size - 1]
  res.writeHead(status, { ...headers, 'content-length': size === 0 ? 0 : end - start + 1, ...(range && { 'content-range': `bytes ${start}-${end}/${size}` }) })
  if (req.method === 'HEAD' || size === 0) return void res.end()
  const stream = createReadStream(draft.filePath, { start, end })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

function requireDraft(store: Store, id: string) {
  const draft = store.getDraft(id)
  if (!draft) throw new ReviewError('draft not found', 404)
  return draft
}

function startExport({ store, media, root, jobs }: Context, draftId: string, revision: number): string {
  const draft = requireDraft(store, draftId)
  const edl = store.getEdl(draftId, revision)
  if (!edl) throw new ReviewError(`edit revision ${revision} not found`, 404)
  const id = randomUUID()
  jobs.set(id, { status: 'running', progress: 0 })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  void media.render({
    file: draft.filePath, clips: edl.clips, outDir: exportDir(draft.projectSlug, root),
    name: `${draft.projectSlug}-v${draft.version}-r${edl.revision}-${stamp}.mp4`,
    onProgress: (progress) => jobs.set(id, { status: 'running', progress }),
  }).then((file) => {
    const note = `Edited from v${draft.version} (edit r${edl.revision}): ${edl.clips.length} clips, ${(editedDurationMs(edl.clips) / 1000).toFixed(1)}s`
    const posted = store.postDraft({ slug: draft.projectSlug, file, note })
    jobs.set(id, { status: 'done', version: posted.draft.version, file })
  }).catch((error: unknown) => jobs.set(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) }))
  return id
}

async function route(context: Context, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const { store, media } = context
  const method = req.method ?? 'GET'
  let m: RegExpExecArray | null
  if (method === 'GET' && (m = /^\/api\/drafts\/([^/]+)\/editor$/.exec(path))) {
    const draft = requireDraft(store, m[1]!)
    const analysis = await media.analysis(draft.filePath)
    const edl = store.getEdl(draft.id) ?? { draftId: draft.id, revision: 0, clips: fullClip(analysis.probe.durationMs), createdAt: 0 }
    return sendJson(res, 200, { ...analysis, edl, cuts: cutsOf(edl.clips, analysis.probe.durationMs) })
  }
  if (method === 'POST' && (m = /^\/api\/drafts\/([^/]+)\/edl$/.exec(path))) {
    const draft = requireDraft(store, m[1]!)
    const clips = parseClips((await readJson(req)).clips, (await media.probe(draft.filePath)).durationMs)
    return sendJson(res, 201, store.saveEdl(draft.id, clips))
  }
  if (method === 'POST' && (m = /^\/api\/drafts\/([^/]+)\/export$/.exec(path))) {
    const revision = (await readJson(req)).revision
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) throw new ReviewError('revision must be a saved edit revision')
    return sendJson(res, 202, { jobId: startExport(context, m[1]!, revision) })
  }
  if (method === 'GET' && (m = /^\/api\/exports\/([^/]+)$/.exec(path))) {
    const job = context.jobs.get(m[1]!)
    if (!job) throw new ReviewError('export not found', 404)
    return sendJson(res, 200, job)
  }
  if (method === 'GET' && path === '/api/projects') return sendJson(res, 200, store.listProjects())
  if (method === 'GET' && (m = /^\/api\/projects\/([^/]+)$/.exec(path))) return sendJson(res, 200, store.getProject(decodeURIComponent(m[1]!)))
  if (method === 'POST' && (m = /^\/api\/drafts\/([^/]+)\/comments$/.exec(path))) {
    const body = await readJson(req)
    const parentId = typeof body.parentId === 'string' ? body.parentId : null
    return sendJson(res, 201, store.addComment({ draftId: m[1]!, parentId, anchor: body.anchor, body: body.body, author: 'thomas' }))
  }
  if (method === 'PATCH' && (m = /^\/api\/comments\/([^/]+)$/.exec(path))) return sendJson(res, 200, store.editComment(m[1]!, (await readJson(req)).body))
  if (method === 'POST' && (m = /^\/api\/comments\/([^/]+)\/status$/.exec(path))) return sendJson(res, 200, store.setStatus(m[1]!, parseStatus((await readJson(req)).status)))
  if (method === 'DELETE' && (m = /^\/api\/comments\/([^/]+)$/.exec(path))) {
    store.deleteComment(m[1]!)
    return void res.writeHead(204).end()
  }
  throw new ReviewError('not found', 404)
}

export function createMiddleware(store: Store, media: Media, root: string) {
  const context: Context = { store, media, root, jobs: new Map() }
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    const path = (req.url ?? '').split('?')[0] ?? ''
    const media = /^\/media\/([^/]+)$/.exec(path)
    if (media && (req.method === 'GET' || req.method === 'HEAD')) return serveMedia(store, media[1]!, req, res)
    if (!path.startsWith('/api/')) return next()
    route(context, req, res, path).catch((error: unknown) => {
      const status = error instanceof ReviewError ? error.status : 500
      sendJson(res, status, { error: error instanceof Error ? error.message : 'internal error' })
    })
  }
}
