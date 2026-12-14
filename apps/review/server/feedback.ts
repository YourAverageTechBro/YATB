import { anchorStartMs, attachmentKind, attachmentsByComment, commentThreads, formatAnchor, formatBytes, type Attachment, type Draft, type ProjectDetail, type Thread } from '../shared/domain.ts'

// `files` maps a comment id to the files attached to it.
export type DraftFeedback = Readonly<{ draft: Draft; threads: readonly Thread[]; files: ReadonlyMap<string, readonly Attachment[]> }>

export function collectFeedback(detail: ProjectDetail, includeAll: boolean): DraftFeedback[] {
  const threads = commentThreads(detail.comments)
  const files = attachmentsByComment(detail.attachments)
  return detail.drafts
    .map((draft) => ({
      draft,
      threads: threads.filter((thread) => thread.root.draftId === draft.id && (includeAll || thread.root.status === 'open')),
      files,
    }))
    .filter((group) => group.threads.length > 0)
}

const short = (id: string) => id.slice(0, 8)
const indent = (text: string, by: string) => text.split('\n').map((line) => by + line).join('\n')
const attached = (files: readonly Attachment[] | undefined, by: string) =>
  (files ?? []).map((file) => `${by}attached ${attachmentKind(file.mime)}: ${file.name} (${formatBytes(file.sizeBytes)}) ${file.filePath}`)
const fileJson = (files: readonly Attachment[] | undefined) =>
  (files ?? []).map(({ id, name, mime, sizeBytes, filePath }) => ({ id, name, kind: attachmentKind(mime), mime, sizeBytes, filePath }))

export function renderFeedback(slug: string, groups: readonly DraftFeedback[], includeAll: boolean): string {
  if (groups.length === 0) return `No ${includeAll ? '' : 'open '}feedback for ${slug}.`
  return groups.map(({ draft, threads, files }) => {
    const header = `== ${slug} v${draft.version} == ${draft.filePath}${draft.note ? `\nnote: ${draft.note}` : ''}`
    const body = threads.map(({ root, replies }) => [
      `[${short(root.id)}] v${draft.version} ${formatAnchor(root.anchor)} ${root.status}`,
      indent(root.body, '  '),
      ...attached(files.get(root.id), '  '),
      ...replies.flatMap((reply) => [indent(`${reply.author} [${short(reply.id)}]: ${reply.body}`, '    '), ...attached(files.get(reply.id), '      ')]),
    ].join('\n')).join('\n\n')
    return `${header}\n\n${body}`
  }).join('\n\n')
}

export function feedbackJson(slug: string, groups: readonly DraftFeedback[]) {
  return {
    slug,
    drafts: groups.map(({ draft, threads, files }) => ({
      draftId: draft.id,
      version: draft.version,
      filePath: draft.filePath,
      note: draft.note,
      threads: threads.map(({ root, replies }) => ({
        id: root.id,
        status: root.status,
        author: root.author,
        body: root.body,
        anchor: root.anchor,
        startMs: anchorStartMs(root.anchor),
        endMs: root.anchor.kind === 'range' ? root.anchor.endMs : null,
        attachments: fileJson(files.get(root.id)),
        replies: replies.map((reply) => ({ id: reply.id, author: reply.author, body: reply.body, createdAt: reply.createdAt, attachments: fileJson(files.get(reply.id)) })),
      })),
    })),
  }
}
