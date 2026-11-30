import { parseArgs } from 'node:util'
import { ReviewError, parseStatus, parseSlug } from '../shared/domain.ts'
import { collectFeedback, feedbackJson, renderFeedback } from './feedback.ts'
import { captionCues, placedClips, sectionStarts, totalMs, withDefaults, wordText, type Edit } from '../shared/edit.ts'
import { cutsOf, isKept, textIn, type Word } from '../shared/edl.ts'
import { resolve } from 'node:path'
import { assertMedia, type Media } from './media.ts'
import type { Store } from './store.ts'

export const HELP = `Usage: npm run review -- <command>

  post <slug> <file> [--title "..."] [--note "..."]   add the next draft of a project
  source <slug> <file> [--label "..."] [--title "..."] add a raw recording, image, or b-roll the editor can use
  feedback <slug> [--all] [--json]                     print open (or all) comment threads
  reply <id-or-prefix> "<text>" [--status addressed|open|resolved]
                                                       reply as claude (default status: addressed)
  list                                                 projects with latest version and open counts
  edl <slug> [--version N]                             JSON of Thomas's edit: script sections of kept clips (source ms) and overlays
`

export type CliContext = Readonly<{ store: Store; media: Media; baseUrl: string; cwd: string }>

function usage(message: string): never {
  throw new ReviewError(`${message} (see --help)`)
}

export function runCli(argv: readonly string[], { store, media, baseUrl, cwd }: CliContext): string {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h' || command === 'help') return HELP.trimEnd()
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        title: { type: 'string' }, label: { type: 'string' }, note: { type: 'string' }, status: { type: 'string' }, version: { type: 'string' },
        all: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (error) {
    return usage(error instanceof Error ? error.message : 'bad arguments')
  }
  const { positionals, values } = parsed
  if (values.help) return HELP.trimEnd()

  switch (command) {
    case 'post': {
      const [slug, file, ...extra] = positionals
      if (!slug || !file || extra.length > 0) usage('post needs <slug> <file>')
      const { project, draft } = store.postDraft({ slug, file, title: values.title, note: values.note, cwd })
      return `Posted ${project.slug} v${draft.version}\n${baseUrl}/#/p/${project.slug}?v=${draft.version}`
    }
    case 'source': {
      const [slug, file, ...extra] = positionals
      if (!slug || !file || extra.length > 0) usage('source needs <slug> <file>')
      assertMedia(resolve(cwd, file))
      const source = store.addSource({ slug, file, label: values.label, title: values.title, cwd })
      return `Added ${source.kind} source "${source.label}" to ${source.projectSlug}\n${baseUrl}/#/p/${source.projectSlug}/edit`
    }
    case 'feedback': {
      const [slug, ...extra] = positionals
      if (!slug || extra.length > 0) usage('feedback needs <slug>')
      const groups = collectFeedback(store.getProject(parseSlug(slug)), values.all === true)
      return values.json ? JSON.stringify(feedbackJson(slug, groups), null, 2) : renderFeedback(slug, groups, values.all === true)
    }
    case 'reply': {
      const [id, text, ...extra] = positionals
      if (!id || !text || extra.length > 0) usage('reply needs <comment-id> "<text>"')
      const { reply, root } = store.replyAsClaude(id, text, values.status === undefined ? 'addressed' : parseStatus(values.status))
      return `Replied [${reply.id.slice(0, 8)}] on [${root.id.slice(0, 8)}], status ${root.status}`
    }
    case 'list': {
      const projects = store.listProjects()
      if (projects.length === 0) return 'No projects yet.'
      return projects.map((p) => `${p.slug}  ${p.latestVersion === null ? 'no drafts' : `v${p.latestVersion}`}  ${p.openCount} open  ${p.title}`).join('\n')
    }
    case 'edl': {
      const [slug, ...extra] = positionals
      if (!slug || extra.length > 0) usage('edl needs <slug>')
      return JSON.stringify(edlJson(store, media, parseSlug(slug), values.version), null, 2)
    }
    default:
      return usage(`unknown command '${command}'`)
  }
}

// Without --version, the newest saved edit; with it, the edit that draft was rendered from.
function edlJson(store: Store, media: Media, slug: string, version: string | undefined) {
  const { drafts, sources } = store.getProject(slug)
  const wanted = version === undefined ? undefined : Number(version)
  if (wanted !== undefined && !Number.isInteger(wanted)) usage('--version must be a draft number')
  const draft = wanted === undefined ? undefined : drafts.find((d) => d.version === wanted)
  if (wanted !== undefined && !draft) throw new ReviewError(`${slug} has no v${wanted}`, 404)
  if (draft && draft.editRevision === null) throw new ReviewError(`${slug} v${wanted} was not made in the editor`, 404)
  const saved = draft ? store.getEdit(slug, draft.editRevision!) : store.getEdit(slug)
  const first = sources.find((s) => s.kind === 'video')
  const firstMs = first && media.cachedProbe(first.filePath)?.durationMs
  const edit: Edit = saved?.edit ?? withDefaults({ sections: first && firstMs ? [{ sourceId: first.id, clips: [{ startMs: 0, endMs: firstMs }] }] : [], overlays: [] })
  const byId = new Map(sources.map((s) => [s.id, s]))
  const starts = sectionStarts(edit)
  const placed = placedClips(edit)
  const sections = edit.sections.map((section, i) => {
    const source = byId.get(section.sourceId)!
    const durationMs = media.cachedProbe(source.filePath)?.durationMs
    const words = media.cachedWords(source.filePath)
    return {
      sourceId: source.id, label: source.label, sourceFile: source.filePath, sourceDurationMs: durationMs ?? null, editedStartMs: starts[i],
      clips: placed.filter((c) => c.section === i).map((c) => ({ sourceStartMs: c.startMs, sourceEndMs: c.endMs, editedStartMs: c.atMs })),
      cuts: durationMs === undefined ? null : cutsOf(section.clips, durationMs).map((c) => ({ ...c, ...(words && { text: textIn(words, c) }) })),
      keptText: words ? words.flatMap((w, index) => (isKept(section.clips, w) ? [wordText(edit, source.id, index, w.text)] : [])).filter(Boolean).join(' ') : null,
    }
  })
  return {
    slug, revision: saved?.revision ?? 0, savedAt: saved ? new Date(saved.createdAt).toISOString() : null,
    renderedAs: drafts.filter((d) => saved && d.editRevision === saved.revision).map((d) => d.version),
    editedDurationMs: totalMs(edit), sections,
    overlays: edit.overlays.map((o) => ({ ...o, ...(o.content.kind === 'media' && { label: byId.get(o.content.sourceId)?.label }) })),
    captions: { ...edit.captions, cues: edit.captions.on ? captionCues(edit, new Map(sources.flatMap((s) => { const w = media.cachedWords(s.filePath); return w ? [[s.id, w] as [string, Word[]]] : [] }))) : [] },
    corrections: edit.corrections,
  }
}
