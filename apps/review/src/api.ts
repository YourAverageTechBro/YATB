import type { Edit, EditRevision } from '../shared/edit.ts'
import type { ExportJob } from '../shared/edl.ts'
import type { Attachment, Comment, CommentStatus, ProjectDetail, ProjectSummary, ReviewAnchor } from '../shared/domain.ts'
import type { EditorPayload, SourceInfo } from '../server/http.ts'

export type { EditorMarker, EditorPayload, SourceInfo } from '../server/http.ts'

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 204) return undefined as T
  const payload = (await response.json()) as T & { error?: string }
  if (!response.ok) throw new Error(payload.error ?? `Request failed (${response.status})`)
  return payload
}

const project = (slug: string) => `/api/projects/${encodeURIComponent(slug)}`

export const api = {
  projects: () => call<ProjectSummary[]>('/api/projects'),
  project: (slug: string) => call<ProjectDetail>(project(slug)),
  pickVideo: () => call<{ file: string | null }>('/api/pick-video', 'POST', {}),
  createProject: (file: string, title: string) => call<{ slug: string }>('/api/projects', 'POST', { file, title }),
  addComment: (draftId: string, input: { parentId?: string; anchor: ReviewAnchor; body: string }) => call<Comment>(`/api/drafts/${draftId}/comments`, 'POST', input),
  editComment: (id: string, body: string) => call<Comment>(`/api/comments/${id}`, 'PATCH', { body }),
  setStatus: (id: string, status: CommentStatus) => call<Comment>(`/api/comments/${id}/status`, 'POST', { status }),
  editor: (slug: string, version?: number) => call<EditorPayload>(`${project(slug)}/editor${version === undefined ? '' : `?v=${version}`}`),
  latestEdit: (slug: string) => call<EditRevision | null>(`${project(slug)}/edits`),
  saveEdit: (slug: string, edit: Edit) => call<EditRevision>(`${project(slug)}/edits`, 'POST', { edit }),
  addSource: (slug: string, file: string, label?: string) => call<SourceInfo>(`${project(slug)}/sources`, 'POST', { file, label }),
  startExport: (slug: string, revision: number, text: Record<string, string>, captions: { cues: string[]; blank: string }) =>
    call<{ jobId: string }>(`${project(slug)}/export`, 'POST', { revision, text, captions }),
  exportJob: (jobId: string) => call<ExportJob>(`/api/exports/${jobId}`),
  deleteComment: (id: string) => call<void>(`/api/comments/${id}`, 'DELETE'),
  // Sends the file's bytes as the body, so a large video streams to disk instead of being read into memory.
  async attachFile(commentId: string, file: File): Promise<Attachment> {
    const response = await fetch(`/api/comments/${commentId}/attachments`, { method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name) }, body: file })
    const payload = (await response.json()) as Attachment & { error?: string }
    if (!response.ok) throw new Error(`${file.name}: ${payload.error ?? `upload failed (${response.status})`}`)
    return payload
  },
}
