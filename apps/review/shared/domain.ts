import type { Source } from './edit.ts'

export type ReviewAnchor =
  | Readonly<{ kind: 'point'; atMs: number }>
  | Readonly<{ kind: 'range'; startMs: number; endMs: number }>

export const COMMENT_STATUSES = ['open', 'addressed', 'resolved'] as const
export type CommentStatus = (typeof COMMENT_STATUSES)[number]
export type Author = 'thomas' | 'claude'

const TRANSITIONS: Readonly<Record<CommentStatus, readonly CommentStatus[]>> = {
  open: ['addressed', 'resolved'],
  addressed: ['open', 'resolved'],
  resolved: ['open'],
}

export function canTransition(from: CommentStatus, to: CommentStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

export function nextStatuses(from: CommentStatus): readonly CommentStatus[] {
  return TRANSITIONS[from]
}

export class ReviewError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export type Project = Readonly<{ slug: string; title: string; createdAt: number }>
// editRevision is the saved edit a draft was rendered from; null for drafts posted from outside the editor.
export type Draft = Readonly<{ id: string; projectSlug: string; version: number; filePath: string; note: string; editRevision: number | null; createdAt: number }>
export type ProjectSummary = Readonly<{
  slug: string
  title: string
  latestVersion: number | null
  openCount: number
  lastActivityAt: number
}>

type CommentBase = Readonly<{
  id: string
  draftId: string
  author: Author
  body: string
  anchor: ReviewAnchor
  createdAt: number
  updatedAt: number
}>
export type RootComment = CommentBase & Readonly<{ parentId: null; status: CommentStatus }>
export type Reply = CommentBase & Readonly<{ parentId: string; status: null }>
export type Comment = RootComment | Reply
export type Thread = Readonly<{ root: RootComment; replies: readonly Reply[] }>

// A file Thomas attaches to a comment as context: a PDF, a photo, or a video. Stored as a copy, so moving the original breaks nothing.
export type Attachment = Readonly<{ id: string; commentId: string; name: string; mime: string; sizeBytes: number; filePath: string; createdAt: number }>
export type AttachmentKind = 'pdf' | 'image' | 'video'

export type ProjectDetail = Readonly<{ project: Project; drafts: readonly Draft[]; comments: readonly Comment[]; attachments: readonly Attachment[]; sources: readonly Source[] }>

export const MAX_ATTACHMENT_BYTES = 4 * 1024 ** 3
const ATTACHMENT_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
}
export const ATTACHMENT_ACCEPT = Object.keys(ATTACHMENT_TYPES).join(',')

// The type comes from the extension, not the browser's guess, so the server only ever serves the three kinds it accepts.
export function parseAttachmentName(input: unknown): { name: string; mime: string } {
  const name = typeof input === 'string' ? input.trim().replace(/[/\\\0]/g, '_') : ''
  const ext = /\.[^.]+$/.exec(name)?.[0]?.toLowerCase() ?? ''
  const mime = ATTACHMENT_TYPES[ext]
  if (!name || name.length > 200 || !mime) throw new ReviewError('attach a PDF, a photo (png, jpg, webp, gif, heic), or a video (mp4, mov, webm)', 415)
  return { name, mime }
}

export function attachmentKind(mime: string): AttachmentKind {
  return mime === 'application/pdf' ? 'pdf' : mime.startsWith('image/') ? 'image' : 'video'
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

export const MAX_BODY_LENGTH = 4000
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function parseSlug(input: unknown): string {
  if (typeof input !== 'string' || !SLUG.test(input)) throw new ReviewError('slug must be kebab-case, like my-video-review')
  return input
}

export function slugFromTitle(title: string): string {
  const slug = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!slug) throw new ReviewError('title needs at least one letter or number')
  return slug
}

export function parseBody(input: unknown): string {
  const body = typeof input === 'string' ? input.trim() : ''
  if (body.length === 0 || body.length > MAX_BODY_LENGTH) throw new ReviewError(`comment must be 1 to ${MAX_BODY_LENGTH} characters`)
  return body
}

export function parseStatus(input: unknown): CommentStatus {
  if (!COMMENT_STATUSES.includes(input as CommentStatus)) throw new ReviewError(`status must be one of ${COMMENT_STATUSES.join(', ')}`)
  return input as CommentStatus
}

function parseMs(input: unknown, name: string): number {
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) throw new ReviewError(`${name} must be a non-negative number of milliseconds`)
  return Math.round(input)
}

export function parseAnchor(input: unknown): ReviewAnchor {
  const value = (input ?? {}) as Record<string, unknown>
  if (value.kind === 'point') return { kind: 'point', atMs: parseMs(value.atMs, 'atMs') }
  if (value.kind === 'range') {
    const startMs = parseMs(value.startMs, 'startMs')
    const endMs = parseMs(value.endMs, 'endMs')
    if (endMs <= startMs) throw new ReviewError('range end must be after its start')
    return { kind: 'range', startMs, endMs }
  }
  throw new ReviewError("anchor.kind must be 'point' or 'range'")
}

export function anchorStartMs(anchor: ReviewAnchor): number {
  return anchor.kind === 'point' ? anchor.atMs : anchor.startMs
}

export function formatTimestamp(milliseconds: number): string {
  const tenths = Math.floor(Math.max(0, milliseconds) / 100)
  const seconds = Math.floor(tenths / 10) % 60
  const minutes = Math.floor(tenths / 600) % 60
  const hours = Math.floor(tenths / 36000)
  const tail = `${String(seconds).padStart(2, '0')}.${tenths % 10}`
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`
}

export function formatAnchor(anchor: ReviewAnchor): string {
  return anchor.kind === 'point' ? formatTimestamp(anchor.atMs) : `${formatTimestamp(anchor.startMs)}–${formatTimestamp(anchor.endMs)}`
}

// Files keyed by the comment they're attached to.
export function attachmentsByComment(attachments: readonly Attachment[]): ReadonlyMap<string, readonly Attachment[]> {
  const byComment = new Map<string, Attachment[]>()
  for (const file of attachments) byComment.set(file.commentId, [...(byComment.get(file.commentId) ?? []), file])
  return byComment
}

export function commentThreads(comments: readonly Comment[]): Thread[] {
  const replies = new Map<string, Reply[]>()
  for (const comment of comments) {
    if (comment.parentId !== null) replies.set(comment.parentId, [...(replies.get(comment.parentId) ?? []), comment])
  }
  return comments.flatMap((comment) => comment.parentId === null ? [{ root: comment, replies: replies.get(comment.id) ?? [] }] : [])
}
