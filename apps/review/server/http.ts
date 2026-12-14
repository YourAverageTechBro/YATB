import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, extname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { MAX_ATTACHMENT_BYTES, ReviewError, parseAttachmentName, parseSlug, parseStatus, slugFromTitle, type Attachment, type Draft } from '../shared/domain.ts'
import { parseEdit, positionAt, totalMs, withDefaults, type Edit, type EditRevision, type Source } from '../shared/edit.ts'
import { fullClip, type ExportJob, type Job, type Peaks, type Probe, type Word } from '../shared/edl.ts'
import { assertMedia, captionPlaylist, pickVideo, editCues, exportDir, exportPlan, type Media, type RenderSource } from './media.ts'
import type { Store } from './store.ts'

export type SourceInfo = Source & Readonly<{ probe: Probe; words: Job<Word[]> | null; peaks: Job<Peaks> | null }>
// A comment pinned to the recording moment it was left on, so the editor can place it wherever that moment now plays.
export type EditorMarker = Readonly<{ id: string; body: string; status: string; sourceId: string; sourceMs: number; endSourceMs: number | null }>
export type MissingSource = Readonly<{ id: string; label: string; filePath: string; error: string }>
// `missing` lists recordings that can no longer be read; the base edit leaves out the sections and overlays that used them.
export type EditorPayload = Readonly<{ sources: readonly SourceInfo[]; missing: readonly MissingSource[]; base: EditRevision; latestRevision: number; markers: readonly EditorMarker[] }>

type Context = Readonly<{ store: Store; media: Media; root: string; jobs: Map<string, ExportJob> }>

type Next = () => void
const MAX_JSON_BYTES = 64 * 1024
// An export carries the text overlays rendered to PNG by the browser.
const MAX_EXPORT_BYTES = 32 * 1024 * 1024
const MIME: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage, limit = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  // Requiring JSON blocks cross-site form posts, which cannot set this header without a CORS preflight.
  if (!req.headers['content-type']?.startsWith('application/json')) throw new ReviewError('content-type must be application/json', 415)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new ReviewError('request body too large', 413)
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

// The path comes only from a DB row, never from the request.
function serveMedia(filePath: string | undefined, req: IncomingMessage, res: ServerResponse, type?: string): void {
  let size = -1
  try { if (filePath) size = statSync(filePath).size } catch { /* missing file is a 404 */ }
  if (!filePath || size < 0) return void sendJson(res, 404, { error: 'media file not found' })

  const headers = { 'content-type': type ?? MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
  const range = parseRange(req.headers.range, size)
  if (range === null) return void res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end()
  const [status, start, end] = range ? [206, range.start, range.end] : [200, 0, size - 1]
  res.writeHead(status, { ...headers, 'content-length': size === 0 ? 0 : end - start + 1, ...(range && { 'content-range': `bytes ${start}-${end}/${size}` }) })
  if (req.method === 'HEAD' || size === 0) return void res.end()
  const stream = createReadStream(filePath, { start, end })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

// The body is the file's raw bytes and x-filename its name. The custom header forces a CORS preflight, so other sites can't post files here.
async function saveAttachment(context: Context, commentId: string, req: IncomingMessage): Promise<Attachment> {
  const header = req.headers['x-filename']
  let raw: string | undefined
  try { raw = typeof header === 'string' ? decodeURIComponent(header) : undefined } catch { /* reported below */ }
  if (raw === undefined) throw new ReviewError('x-filename header must name the file')
  const { name, mime } = parseAttachmentName(raw)
  const tooBig = () => new ReviewError('attachment is larger than 4 GB', 413)
  if (Number(req.headers['content-length']) > MAX_ATTACHMENT_BYTES) throw tooBig()
  const comment = context.store.findComment(commentId)
  const id = randomUUID()
  const dir = join(context.root, 'attachments', id)
  const filePath = join(dir, name)
  mkdirSync(dir, { recursive: true })
  let sizeBytes = 0
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      sizeBytes += chunk.length
      done(sizeBytes > MAX_ATTACHMENT_BYTES ? tooBig() : null, chunk)
    },
  })
  try {
    await pipeline(req, count, createWriteStream(filePath))
    if (sizeBytes === 0) throw new ReviewError('attachment is empty')
    return context.store.addAttachment({ id, commentId: comment.id, name, mime, sizeBytes, filePath })
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

// The browser names files by absolute path on this Mac; refuse anything that is not a readable video or image before it is stored.
function parseMediaPath(input: unknown): string {
  if (typeof input !== 'string' || !input.startsWith('/')) throw new ReviewError('file must be an absolute path')
  try { statSync(input) } catch { throw new ReviewError(`${input} is not a file`) }
  assertMedia(input)
  return input
}

function requireProject(store: Store, slug: string) {
  return store.getProject(parseSlug(decodeURIComponent(slug)))
}

async function sourceInfo(media: Media, source: Source): Promise<SourceInfo> {
  const probe = await media.probe(source.filePath)
  const analyzable = source.kind === 'video' && probe.hasAudio
  return { ...source, probe, words: analyzable ? media.transcribe(source.filePath) : null, peaks: analyzable ? media.peaks(source.filePath) : null }
}

// Each source is probed on its own, so a moved or deleted file only drops that recording instead of failing the project.
async function readSources(media: Media, sources: readonly Source[]): Promise<{ readable: SourceInfo[]; missing: MissingSource[] }> {
  const results = await Promise.all(sources.map(async (s) => {
    try { return { ok: true as const, info: await sourceInfo(media, s) } } catch (error) {
      return { ok: false as const, missing: { id: s.id, label: s.label, filePath: s.filePath, error: error instanceof Error ? error.message : String(error) } }
    }
  }))
  return { readable: results.flatMap((r) => (r.ok ? [r.info] : [])), missing: results.flatMap((r) => (r.ok ? [] : [r.missing])) }
}

async function sourceLimits(media: Media, sources: readonly Source[]) {
  const { readable } = await readSources(media, sources)
  return new Map(readable.map((s) => [s.id, { kind: s.kind, durationMs: s.probe.durationMs }] as const))
}

function withoutMissing(edit: Edit, readable: ReadonlySet<string>): Edit {
  return {
    ...edit,
    sections: edit.sections.filter((s) => readable.has(s.sourceId)),
    overlays: edit.overlays.filter((o) => o.content.kind === 'text' || readable.has(o.content.sourceId)),
  }
}

// Where a draft's comment sits in the recordings: through the edit it was rendered from, or directly when the draft file is itself a source.
function markerSource(sources: readonly Source[], draft: Draft, made: EditRevision | undefined, atMs: number): { sourceId: string; sourceMs: number } | null {
  if (made) {
    const pos = positionAt(made.edit, atMs)
    const section = made.edit.sections[pos.section]
    return section ? { sourceId: section.sourceId, sourceMs: pos.sourceMs } : null
  }
  const own = sources.find((s) => s.filePath === draft.filePath)
  return own ? { sourceId: own.id, sourceMs: atMs } : null
}

// Opens the edit the requested draft was rendered from, else the newest saved edit, else the whole first recording. A project with
// drafts but no sources (posted before sources existed) adopts the opened draft's file as its first source.
async function editorPayload({ store, media }: Context, slug: string, version: number | undefined): Promise<EditorPayload> {
  let project = requireProject(store, slug)
  const draft = version === undefined ? project.drafts.at(-1) : project.drafts.find((d) => d.version === version)
  if (version !== undefined && !draft) throw new ReviewError(`no draft v${version}`, 404)
  if (project.sources.length === 0) {
    if (!draft) throw new ReviewError('add a source recording first: npm run review -- source <slug> <file>', 404)
    assertMedia(draft.filePath)
    store.addSource({ slug: project.project.slug, file: draft.filePath })
    project = requireProject(store, slug)
  }
  const { readable: sources, missing } = await readSources(media, project.sources)
  const ids = new Set(sources.map((s) => s.id))
  const latest = store.getEdit(project.project.slug)
  const made = version !== undefined && draft?.editRevision ? store.getEdit(project.project.slug, draft.editRevision) : undefined
  const first = sources.find((s) => s.kind === 'video')
  if (!first) throw new ReviewError('the project has no video source to edit', 422)
  const own = draft && sources.find((s) => s.filePath === draft.filePath)
  const fresh = withDefaults({ sections: [{ sourceId: (own ?? first).id, clips: fullClip((own ?? first).probe.durationMs) }], overlays: [] })
  const saved = made ?? latest
  const kept = saved && withoutMissing(saved.edit, ids)
  const base = kept && kept.sections.length > 0 ? { ...saved, edit: kept } : { projectSlug: project.project.slug, revision: 0, edit: fresh, createdAt: 0 }
  const rendered = draft?.editRevision != null ? store.getEdit(project.project.slug, draft.editRevision) : undefined
  const markers = draft ? project.comments.filter((c) => c.draftId === draft.id && c.parentId === null).flatMap((c) => {
    const start = markerSource(project.sources, draft, rendered, c.anchor.kind === 'point' ? c.anchor.atMs : c.anchor.startMs)
    const end = c.anchor.kind === 'range' ? markerSource(project.sources, draft, rendered, c.anchor.endMs) : null
    return start ? [{ id: c.id, body: c.body, status: c.status ?? 'open', ...start, endSourceMs: end?.sourceId === start.sourceId ? end.sourceMs : null }] : []
  }) : []
  return { sources, missing, base, latestRevision: latest?.revision ?? 0, markers }
}

function decodePng(dataUrl: unknown): Buffer {
  const match = typeof dataUrl === 'string' ? /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null
  if (!match) throw new ReviewError('text overlay images must be PNG data URLs')
  return Buffer.from(match[1]!, 'base64')
}

type CaptionImages = Readonly<{ cues: readonly unknown[]; blank: unknown }>

async function startExport({ store, media, root, jobs }: Context, slug: string, revision: number, text: Record<string, unknown>, captions: CaptionImages | null): Promise<string> {
  const project = requireProject(store, slug)
  const saved = store.getEdit(project.project.slug, revision)
  if (!saved) throw new ReviewError(`edit revision ${revision} not found`, 404)
  const { readable } = await readSources(media, project.sources)
  const sources = new Map<string, RenderSource>(readable.map((s) => [s.id, { filePath: s.filePath, kind: s.kind, probe: s.probe }]))
  const dir = join(root, 'cache', `text-${randomUUID()}`)
  const textImages = new Map(saved.edit.overlays.filter((o) => o.content.kind === 'text' && text[o.id] !== undefined).map((o) => [o.id, join(dir, `${o.id}.png`)] as const))
  const cues = editCues(media, readable, saved.edit)
  if (cues.length > 0 && (!captions || captions.cues.length !== cues.length)) throw new ReviewError(`captions need ${cues.length} rendered images; export from the editor`, 422)
  const playlist = cues.length > 0 ? join(dir, 'captions.ffconcat') : null
  const plan = exportPlan(saved.edit, sources, textImages, playlist)
  mkdirSync(dir, { recursive: true })
  for (const [id, path] of textImages) writeFileSync(path, decodePng(text[id]))
  if (playlist && captions) {
    captions.cues.forEach((png, i) => writeFileSync(join(dir, `cue-${i}.png`), decodePng(png)))
    writeFileSync(join(dir, 'blank.png'), decodePng(captions.blank))
    writeFileSync(playlist, captionPlaylist(cues, plan.durationMs, (i) => `cue-${i}.png`, 'blank.png'))
  }
  const id = randomUUID()
  jobs.set(id, { status: 'running', progress: 0 })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const slugName = project.project.slug
  void media.render({
    plan, outDir: exportDir(slugName, root), name: `${slugName}-r${saved.revision}-${stamp}-${id.slice(0, 4)}.mp4`,
    onProgress: (progress) => jobs.set(id, { status: 'running', progress }),
  }).then((file) => {
    const { sections, overlays } = saved.edit
    const clips = sections.reduce((n, s) => n + s.clips.length, 0)
    const note = `Edit r${saved.revision}: ${clips} clips from ${new Set(sections.map((s) => s.sourceId)).size} recordings${overlays.length ? `, ${overlays.length} overlays` : ''}, ${(totalMs(saved.edit) / 1000).toFixed(1)}s`
    const posted = store.postDraft({ slug: slugName, file, note, editRevision: saved.revision })
    jobs.set(id, { status: 'done', version: posted.draft.version, file })
  }).catch((error: unknown) => jobs.set(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) }))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
  return id
}

async function route(context: Context, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
  const { store, media } = context
  const method = req.method ?? 'GET'
  let m: RegExpExecArray | null
  if (method === 'GET' && (m = /^\/api\/projects\/([^/]+)\/editor$/.exec(path))) {
    const version = Number(query.get('v'))
    return sendJson(res, 200, await editorPayload(context, m[1]!, query.has('v') && Number.isInteger(version) ? version : undefined))
  }
  if (method === 'GET' && (m = /^\/api\/projects\/([^/]+)\/edits$/.exec(path))) return sendJson(res, 200, store.getEdit(requireProject(store, m[1]!).project.slug) ?? null)
  if (method === 'POST' && (m = /^\/api\/projects\/([^/]+)\/edits$/.exec(path))) {
    const project = requireProject(store, m[1]!)
    const edit = parseEdit((await readJson(req, 1024 * 1024)).edit, await sourceLimits(media, project.sources))
    return sendJson(res, 201, store.saveEdit(project.project.slug, edit))
  }
  if (method === 'POST' && (m = /^\/api\/projects\/([^/]+)\/sources$/.exec(path))) {
    const body = await readJson(req)
    const file = parseMediaPath(body.file)
    const source = store.addSource({ slug: requireProject(store, m[1]!).project.slug, file, label: typeof body.label === 'string' ? body.label : undefined })
    return sendJson(res, 201, await sourceInfo(media, source))
  }
  // A new project starts from one recording, like opening a video in Descript; sourceInfo starts its transcription.
  if (method === 'POST' && path === '/api/projects') {
    const body = await readJson(req)
    const file = parseMediaPath(body.file)
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : basename(file, extname(file))
    const slug = slugFromTitle(title)
    if (store.listProjects().some((p) => p.slug === slug)) {
      // Picking the same video again reopens its project; a different video with the same name must not join it.
      if (store.getProject(slug).sources.some((s) => s.filePath === file)) return sendJson(res, 200, { slug })
      throw new ReviewError(`A project named ${slug} already exists. Pick another title.`, 409)
    }
    const source = store.addSource({ slug, file, title, label: 'Main take' })
    await sourceInfo(media, source)
    return sendJson(res, 201, { slug })
  }
  if (method === 'POST' && path === '/api/pick-video') {
    await readJson(req) // the JSON content type keeps other sites from opening a picker on this Mac
    return sendJson(res, 200, { file: await pickVideo() })
  }
  if (method === 'POST' && (m = /^\/api\/projects\/([^/]+)\/export$/.exec(path))) {
    const body = await readJson(req, MAX_EXPORT_BYTES)
    const revision = body.revision
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) throw new ReviewError('revision must be a saved edit revision')
    const text = typeof body.text === 'object' && body.text !== null ? body.text as Record<string, unknown> : {}
    const captions = typeof body.captions === 'object' && body.captions !== null && Array.isArray((body.captions as CaptionImages).cues) ? body.captions as CaptionImages : null
    return sendJson(res, 202, { jobId: await startExport(context, m[1]!, revision, text, captions) })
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
  if (method === 'POST' && (m = /^\/api\/comments\/([^/]+)\/attachments$/.exec(path))) return sendJson(res, 201, await saveAttachment(context, m[1]!, req))
  if (method === 'PATCH' && (m = /^\/api\/comments\/([^/]+)$/.exec(path))) return sendJson(res, 200, store.editComment(m[1]!, (await readJson(req)).body))
  if (method === 'POST' && (m = /^\/api\/comments\/([^/]+)\/status$/.exec(path))) return sendJson(res, 200, store.setStatus(m[1]!, parseStatus((await readJson(req)).status)))
  if (method === 'DELETE' && (m = /^\/api\/comments\/([^/]+)$/.exec(path))) {
    store.deleteComment(m[1]!)
    return void res.writeHead(204).end()
  }
  throw new ReviewError('not found', 404)
}

// Every recording a project can edit is transcribed in the background when the server starts, so its editor opens ready.
export function warmUp(store: Store, media: Media): void {
  for (const { slug } of store.listProjects()) {
    const project = store.getProject(slug)
    const files = project.sources.length > 0 ? project.sources.filter((s) => s.kind === 'video').map((s) => s.filePath) : project.drafts.slice(-1).map((d) => d.filePath)
    for (const file of files) media.prepare(file).catch(() => { /* an unreadable file shows as missing in its editor */ })
  }
}

export function createMiddleware(store: Store, media: Media, root: string) {
  const context: Context = { store, media, root, jobs: new Map() }
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    const [path = '', search = ''] = (req.url ?? '').split('?')
    const media = /^\/media\/(?:(source|attachment)\/)?([^/]+)$/.exec(path)
    if (media && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = media[2]!
      if (media[1] === 'attachment') { const file = store.getAttachment(id); return serveMedia(file?.filePath, req, res, file?.mime) }
      return serveMedia(media[1] ? store.getSource(id)?.filePath : store.getDraft(id)?.filePath, req, res)
    }
    if (!path.startsWith('/api/')) return next()
    route(context, req, res, path, new URLSearchParams(search)).catch((error: unknown) => {
      const status = error instanceof ReviewError ? error.status : 500
      sendJson(res, status, { error: error instanceof Error ? error.message : 'internal error' })
    })
  }
}
