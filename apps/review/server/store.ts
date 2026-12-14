import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ReviewError, anchorStartMs, canTransition, parseAnchor, parseBody, parseSlug,
  type Attachment, type Author, type Comment, type CommentStatus, type Draft, type Project, type ProjectDetail, type ProjectSummary, type ReviewAnchor,
} from '../shared/domain.ts'
import { withDefaults, type Edit, type EditRevision, type Source, type SourceKind } from '../shared/edit.ts'

const SCHEMA = `
create table if not exists project (
  slug text primary key, title text not null, created_at integer not null
);
create table if not exists draft (
  id text primary key,
  project_slug text not null references project(slug),
  version integer not null,
  file_path text not null,
  note text not null default '',
  created_at integer not null,
  unique (project_slug, version)
);
create table if not exists comment (
  id text primary key,
  draft_id text not null references draft(id),
  parent_id text references comment(id) on delete cascade,
  author text not null check (author in ('thomas', 'claude')),
  body text not null,
  anchor_start_ms integer not null,
  anchor_end_ms integer,
  status text check (status in ('open', 'addressed', 'resolved')),
  created_at integer not null,
  updated_at integer not null,
  check ((parent_id is null) = (status is not null))
);
create index if not exists comment_draft on comment(draft_id);
create table if not exists comment_attachment (
  id text primary key,
  comment_id text not null references comment(id) on delete cascade,
  name text not null,
  mime text not null,
  size_bytes integer not null,
  file_path text not null,
  created_at integer not null
);
create index if not exists comment_attachment_comment on comment_attachment(comment_id);
create table if not exists source (
  id text primary key,
  project_slug text not null references project(slug),
  file_path text not null,
  label text not null,
  kind text not null check (kind in ('video', 'image')),
  created_at integer not null,
  unique (project_slug, file_path)
);
create table if not exists edit_revision (
  project_slug text not null references project(slug),
  revision integer not null,
  edit text not null,
  created_at integer not null,
  primary key (project_slug, revision)
);
create table if not exists edl_migrated (
  draft_id text not null, revision integer not null, primary key (draft_id, revision)
);
create table if not exists edl_revision (
  draft_id text not null references draft(id),
  revision integer not null,
  clips text not null,
  created_at integer not null,
  primary key (draft_id, revision)
);
`

type Row = Record<string, string | number | null>
const IMAGE = /\.(png|jpe?g|webp|gif)$/i

export function sourceKind(file: string): SourceKind {
  return IMAGE.test(file) ? 'image' : 'video'
}

export function defaultDbPath(): string {
  return process.env.YATB_REVIEW_DB ?? join(homedir(), '.yatb-review', 'review.db')
}

function toDraft(row: Row): Draft {
  return { id: String(row.id), projectSlug: String(row.project_slug), version: Number(row.version), filePath: String(row.file_path), note: String(row.note), editRevision: row.edit_revision === null || row.edit_revision === undefined ? null : Number(row.edit_revision), createdAt: Number(row.created_at) }
}

function toSource(row: Row): Source {
  return { id: String(row.id), projectSlug: String(row.project_slug), filePath: String(row.file_path), label: String(row.label), kind: row.kind as SourceKind, createdAt: Number(row.created_at) }
}

function existingFile(file: string, cwd?: string): string {
  const filePath = resolve(cwd ?? process.cwd(), file)
  let isFile = false
  try { isFile = statSync(filePath).isFile() } catch { /* reported below */ }
  if (!isFile) throw new ReviewError(`${filePath} is not a file`)
  return filePath
}

function toComment(row: Row): Comment {
  const anchor: ReviewAnchor = row.anchor_end_ms === null
    ? { kind: 'point', atMs: Number(row.anchor_start_ms) }
    : { kind: 'range', startMs: Number(row.anchor_start_ms), endMs: Number(row.anchor_end_ms) }
  const base = { id: String(row.id), draftId: String(row.draft_id), author: row.author as Author, body: String(row.body), anchor, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) }
  // The CHECK constraint guarantees status is set exactly for roots.
  return row.parent_id === null
    ? { ...base, parentId: null, status: row.status as CommentStatus }
    : { ...base, parentId: String(row.parent_id), status: null }
}

function toAttachment(row: Row): Attachment {
  return { id: String(row.id), commentId: String(row.comment_id), name: String(row.name), mime: String(row.mime), sizeBytes: Number(row.size_bytes), filePath: String(row.file_path), createdAt: Number(row.created_at) }
}

export type Store = ReturnType<typeof openStore>

export function openStore(path: string = defaultDbPath()) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000; pragma foreign_keys = on;')
  db.exec(SCHEMA)
  if (!(db.prepare('pragma table_info(draft)').all() as Row[]).some((c) => c.name === 'edit_revision')) db.exec('alter table draft add column edit_revision integer')

  const all = (sql: string, ...params: (string | number)[]): Row[] => db.prepare(sql).all(...params) as Row[]
  const one = (sql: string, ...params: (string | number)[]): Row | undefined => db.prepare(sql).get(...params) as Row | undefined

  // IMMEDIATE takes the write lock up front so concurrent CLI and server writers queue on busy_timeout.
  function transaction<T>(work: () => T): T {
    db.exec('begin immediate')
    try {
      const result = work()
      db.exec('commit')
      return result
    } catch (error) {
      db.exec('rollback')
      throw error
    }
  }

  function getDraft(id: string): Draft | undefined {
    const row = one('select * from draft where id = ?', id)
    return row && toDraft(row)
  }

  function getSource(id: string): Source | undefined {
    const row = one('select * from source where id = ?', id)
    return row && toSource(row)
  }

  function listSources(slug: string): Source[] {
    return all('select * from source where project_slug = ? order by created_at, rowid', slug).map(toSource)
  }

  function getEdit(slug: string, revision?: number): EditRevision | undefined {
    const row = revision === undefined
      ? one('select * from edit_revision where project_slug = ? order by revision desc limit 1', slug)
      : one('select * from edit_revision where project_slug = ? and revision = ?', slug, revision)
    return row && { projectSlug: slug, revision: Number(row.revision), edit: withDefaults(JSON.parse(String(row.edit)) as Edit), createdAt: Number(row.created_at) }
  }

  function ensureProject(slug: string, title?: string): void {
    db.prepare('insert or ignore into project (slug, title, created_at) values (?, ?, ?)').run(slug, title?.trim() || slug, Date.now())
  }

  function insertSource(slug: string, filePath: string, label?: string): Source {
    const existing = one('select * from source where project_slug = ? and file_path = ?', slug, filePath)
    if (existing) return toSource(existing)
    const id = randomUUID()
    const name = label?.trim() || filePath.split('/').at(-1)!.replace(/\.[^.]+$/, '')
    db.prepare('insert into source (id, project_slug, file_path, label, kind, created_at) values (?, ?, ?, ?, ?, ?)').run(id, slug, filePath, name, sourceKind(filePath), Date.now())
    return getSource(id)!
  }

  // Edits made before sources existed were saved per draft, cutting that draft's own file. Each becomes a one-section project
  // edit. It runs on every open, inside the write lock, so a second process or an older server still writing edl_revision
  // never duplicates or loses a row. Rows whose file is gone are marked done without a source.
  function appendEdit(slug: string, edit: Edit, createdAt: number): void {
    db.prepare('insert into edit_revision (project_slug, revision, edit, created_at) select ?, coalesce(max(revision), 0) + 1, ?, ? from edit_revision where project_slug = ?')
      .run(slug, JSON.stringify(edit), createdAt, slug)
  }

  transaction(() => {
    const rows = all(`select e.*, d.project_slug, d.file_path from edl_revision e join draft d on d.id = e.draft_id
      where not exists (select 1 from edl_migrated m where m.draft_id = e.draft_id and m.revision = e.revision) order by e.created_at`)
    for (const row of rows) {
      db.prepare('insert into edl_migrated (draft_id, revision) values (?, ?)').run(String(row.draft_id), Number(row.revision))
      if (!existsSync(String(row.file_path))) continue
      const slug = String(row.project_slug)
      const source = insertSource(slug, String(row.file_path))
      const edit = withDefaults({ sections: [{ sourceId: source.id, clips: JSON.parse(String(row.clips)) }], overlays: [] })
      appendEdit(slug, edit, Number(row.created_at))
    }
  })

  function getComment(id: string): Comment {
    const row = one('select * from comment where id = ?', id)
    if (!row) throw new ReviewError('comment not found', 404)
    return toComment(row)
  }

  function findComment(idOrPrefix: string): Comment {
    if (!/^[0-9a-f-]{4,36}$/.test(idOrPrefix)) throw new ReviewError(`'${idOrPrefix}' is not a comment id or id prefix`)
    const rows = all('select * from comment where id like ? limit 2', `${idOrPrefix}%`)
    if (rows.length === 0) throw new ReviewError(`no comment matches '${idOrPrefix}'`, 404)
    if (rows.length > 1) throw new ReviewError(`'${idOrPrefix}' matches more than one comment; use more characters`, 409)
    return toComment(rows[0]!)
  }

  function setStatus(id: string, to: CommentStatus): Comment {
    const comment = getComment(id)
    if (comment.parentId !== null) throw new ReviewError('only a thread root has a status')
    if (comment.status !== to) {
      if (!canTransition(comment.status, to)) throw new ReviewError(`cannot change status from ${comment.status} to ${to}`, 409)
      db.prepare('update comment set status = ?, updated_at = ? where id = ?').run(to, Date.now(), id)
    }
    return getComment(id)
  }

  function insertComment(input: { draftId: string; parentId?: string | null; anchor: unknown; body: unknown; author: Author }): Comment {
    const body = parseBody(input.body)
    if (!getDraft(input.draftId)) throw new ReviewError('draft not found', 404)
    // Replies inherit the root's anchor so every row carries a timestamp.
    let anchor: ReviewAnchor
    if (input.parentId) {
      const parent = getComment(input.parentId)
      if (parent.parentId !== null) throw new ReviewError('replies attach to a thread root')
      if (parent.draftId !== input.draftId) throw new ReviewError('reply must be on the same draft as its parent')
      anchor = parent.anchor
    } else anchor = parseAnchor(input.anchor)
    const id = randomUUID()
    const now = Date.now()
    db.prepare('insert into comment (id, draft_id, parent_id, author, body, anchor_start_ms, anchor_end_ms, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.draftId, input.parentId ?? null, input.author, body, anchorStartMs(anchor), anchor.kind === 'range' ? anchor.endMs : null, input.parentId ? null : 'open', now, now)
    return getComment(id)
  }

  return {
    close: () => db.close(),
    getDraft,
    getSource,
    listSources,
    getEdit,
    findComment,

    addSource(input: { slug: string; file: string; label?: string; title?: string; cwd?: string }): Source {
      const slug = parseSlug(input.slug)
      const filePath = existingFile(input.file, input.cwd)
      return transaction(() => { ensureProject(slug, input.title); return insertSource(slug, filePath, input.label) })
    },

    // Append-only so every edit, undo included, stays recoverable; callers validate the edit against the sources first.
    saveEdit(slug: string, edit: Edit): EditRevision {
      return transaction(() => {
        if (!one('select 1 from project where slug = ?', slug)) throw new ReviewError('project not found', 404)
        appendEdit(slug, edit, Date.now())
        return getEdit(slug)!
      })
    },
    setStatus: (id: string, to: CommentStatus) => transaction(() => setStatus(id, to)),
    addComment: (input: Parameters<typeof insertComment>[0]) => transaction(() => insertComment(input)),

    postDraft(input: { slug: string; file: string; title?: string; note?: string; cwd?: string; editRevision?: number }): { project: Project; draft: Draft } {
      const slug = parseSlug(input.slug)
      const filePath = existingFile(input.file, input.cwd)
      return transaction(() => {
        const now = Date.now()
        ensureProject(slug, input.title)
        const id = randomUUID()
        db.prepare('insert into draft (id, project_slug, version, file_path, note, edit_revision, created_at) select ?, ?, coalesce(max(version), 0) + 1, ?, ?, ?, ? from draft where project_slug = ?')
          .run(id, slug, filePath, input.note?.trim() ?? '', input.editRevision ?? null, now, slug)
        const project = one('select * from project where slug = ?', slug)!
        return { project: { slug, title: String(project.title), createdAt: Number(project.created_at) }, draft: getDraft(id)! }
      })
    },

    listProjects(): ProjectSummary[] {
      return all(`
        select p.slug, p.title,
          (select max(version) from draft d where d.project_slug = p.slug) as latest,
          (select count(*) from comment c join draft d on d.id = c.draft_id where d.project_slug = p.slug and c.status = 'open') as open_count,
          max(p.created_at,
            coalesce((select max(created_at) from draft d where d.project_slug = p.slug), 0),
            coalesce((select max(c.updated_at) from comment c join draft d on d.id = c.draft_id where d.project_slug = p.slug), 0)) as activity
        from project p order by activity desc`)
        .map((row) => ({ slug: String(row.slug), title: String(row.title), latestVersion: row.latest === null ? null : Number(row.latest), openCount: Number(row.open_count), lastActivityAt: Number(row.activity) }))
    },

    getProject(slug: string): ProjectDetail {
      const project = one('select * from project where slug = ?', slug)
      if (!project) throw new ReviewError('project not found', 404)
      return {
        project: { slug, title: String(project.title), createdAt: Number(project.created_at) },
        drafts: all('select * from draft where project_slug = ? order by version', slug).map(toDraft),
        comments: all('select c.* from comment c join draft d on d.id = c.draft_id where d.project_slug = ? order by c.anchor_start_ms, c.created_at', slug).map(toComment),
        attachments: all('select a.* from comment_attachment a join comment c on c.id = a.comment_id join draft d on d.id = c.draft_id where d.project_slug = ? order by a.created_at', slug).map(toAttachment),
        sources: listSources(slug),
      }
    },

    editComment(id: string, body: unknown): Comment {
      const text = parseBody(body)
      getComment(id)
      db.prepare('update comment set body = ?, updated_at = ? where id = ?').run(text, Date.now(), id)
      return getComment(id)
    },

    // The cascade removes the rows of the comment and its replies; their copied files go with them.
    deleteComment(id: string): void {
      getComment(id)
      const files = all('select a.file_path from comment_attachment a join comment c on c.id = a.comment_id where c.id = ? or c.parent_id = ?', id, id).map((row) => String(row.file_path))
      db.prepare('delete from comment where id = ?').run(id)
      for (const file of files) rmSync(dirname(file), { recursive: true, force: true })
    },

    // The caller has already copied the file to filePath, in a folder of its own named by attachmentId.
    addAttachment(input: { id: string; commentId: string; name: string; mime: string; sizeBytes: number; filePath: string }): Attachment {
      getComment(input.commentId)
      db.prepare('insert into comment_attachment (id, comment_id, name, mime, size_bytes, file_path, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .run(input.id, input.commentId, input.name, input.mime, input.sizeBytes, input.filePath, Date.now())
      return toAttachment(one('select * from comment_attachment where id = ?', input.id)!)
    },

    getAttachment(id: string): Attachment | undefined {
      const row = one('select * from comment_attachment where id = ?', id)
      return row ? toAttachment(row) : undefined
    },

    replyAsClaude(idOrPrefix: string, text: unknown, status: CommentStatus = 'addressed'): { reply: Comment; root: Comment } {
      return transaction(() => {
        const target = findComment(idOrPrefix)
        const rootId = target.parentId ?? target.id
        const root = setStatus(rootId, status)
        const reply = insertComment({ draftId: target.draftId, parentId: rootId, anchor: null, body: text, author: 'claude' })
        return { reply, root }
      })
    },
  }
}
