import { parseArgs } from 'node:util'
import { ReviewError, parseStatus, parseSlug } from '../shared/domain.ts'
import { collectFeedback, feedbackJson, renderFeedback } from './feedback.ts'
import { parseEdit, placedClips, sectionStarts, totalMs, withClips, withDefaults, wordText, type Edit } from '../shared/edit.ts'
import { cut, cutsOf, fullClip, isKept, restore, textIn, tokensOf, wordSpan } from '../shared/edl.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertMedia, editCues, type Media } from './media.ts'
import type { Store } from './store.ts'

export const HELP = `Usage: npm run review -- <command>

  post <slug> <file> [--title "..."] [--note "..."]   add the next draft of a project
  source <slug> <file> [--label "..."] [--title "..."] add a raw recording, image, or b-roll the editor can use
  feedback <slug> [--all] [--json]                     print open (or all) comment threads
  reply <id-or-prefix> "<text>" [--status addressed|open|resolved]
                                                       reply as claude (default status: addressed)
  list                                                 projects with latest version and open counts
  edl <slug> [--version N]                             JSON of Thomas's edit: script sections of kept clips (source ms) and overlays
  script <slug>                                        the current edit's script with word numbers; [cut words] in brackets
  cut <slug> <first>-<last>... [--section N] [--restore]
                                                       cut (or restore) word ranges of section N (default 0) as the next edit revision
  edit <slug>                                          the current edit as JSON: {"revision": R, "edit": {...}}
  save-edit <slug> <file.json>                         save an edited copy of that JSON; refused if a newer revision landed since R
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
        section: { type: 'string' }, all: { type: 'boolean' }, restore: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (error) {
    return usage(error instanceof Error ? error.message : 'bad arguments')
  }
  const { positionals, values } = parsed
  if (values.help) return HELP.trimEnd()
  const savedLine = (saved: { revision: number; edit: Edit }, slug: string) =>
    `Saved r${saved.revision}, ${(totalMs(saved.edit) / 1000).toFixed(1)}s\n${baseUrl}/#/p/${slug}/edit`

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
    case 'script': {
      const [slug, ...extra] = positionals
      if (!slug || extra.length > 0) usage('script needs <slug>')
      return scriptText(currentEdit(store, media, parseSlug(slug)))
    }
    case 'cut': {
      const [slug, ...ranges] = positionals
      if (!slug || ranges.length === 0) usage('cut needs <slug> and at least one <first>-<last> word range')
      const current = currentEdit(store, media, parseSlug(slug))
      const index = values.section === undefined ? 0 : Number(values.section)
      const section = current.edit.sections[index]
      if (!section) usage(`--section must be 0 to ${current.edit.sections.length - 1}`)
      const { words, durationMs } = current.recording(section.sourceId)
      let clips = section.clips
      const touched = ranges.map((range) => {
        const match = /^(\d+)(?:-(\d+))?$/.exec(range)
        const [first, last] = match ? [Number(match[1]), Number(match[2] ?? match[1])] : [NaN, NaN]
        if (!(first <= last && last < words.length)) usage(`'${range}' is not a word range from 0 to ${words.length - 1}`)
        const span = wordSpan(words, first, last)
        clips = values.restore ? restore(clips, span, durationMs) : cut(clips, span, durationMs)
        return `${first}-${last} "${words.slice(first, last + 1).map((w) => w.text).join(' ')}"`
      })
      if (clips.length === 0) usage('that would cut the whole section; cut fewer words')
      const saved = store.saveEdit(current.slug, withClips(current.edit, index, clips))
      return `${values.restore ? 'Restored' : 'Cut'} ${touched.join(', ')}\n${savedLine(saved, current.slug)}`
    }
    case 'edit': {
      const [slug, ...extra] = positionals
      if (!slug || extra.length > 0) usage('edit needs <slug>')
      const { revision, edit } = currentEdit(store, media, parseSlug(slug))
      return JSON.stringify({ revision, edit }, null, 2)
    }
    case 'save-edit': {
      const [slug, file, ...extra] = positionals
      if (!slug || !file || extra.length > 0) usage('save-edit needs <slug> <file.json>')
      const current = currentEdit(store, media, parseSlug(slug))
      let input: { revision?: unknown; edit?: unknown }
      try { input = JSON.parse(readFileSync(resolve(cwd, file), 'utf8')) } catch (error) { throw new ReviewError(`cannot read ${file}: ${error instanceof Error ? error.message : error}`) }
      if (input.revision !== current.revision) throw new ReviewError(`${file} was based on r${String(input.revision)} but ${current.slug} is at r${current.revision}; run edit again and redo the change`, 409)
      const saved = store.saveEdit(current.slug, parseEdit(input.edit, current.limits))
      return savedLine(saved, current.slug)
    }
    default:
      return usage(`unknown command '${command}'`)
  }
}

// The newest saved edit (or the whole first recording) with what is needed to change it; recordings must have been opened once.
function currentEdit(store: Store, media: Media, slug: string) {
  const { sources } = store.getProject(slug)
  const probes = new Map(sources.map((s) => [s.id, media.cachedProbe(s.filePath)] as const))
  const limits = new Map(sources.flatMap((s) => { const p = probes.get(s.id); return p ? [[s.id, { kind: s.kind, durationMs: p.durationMs }] as const] : [] }))
  const saved = store.getEdit(slug)
  const first = sources.find((s) => s.kind === 'video' && probes.get(s.id))
  if (!saved && !first) throw new ReviewError(`${slug} has no transcribed recording yet; open it in the editor first`, 404)
  const edit = saved?.edit ?? withDefaults({ sections: [{ sourceId: first!.id, clips: fullClip(probes.get(first!.id)!.durationMs) }], overlays: [] })
  const recording = (sourceId: string) => {
    const source = sources.find((s) => s.id === sourceId)!
    const words = media.cachedWords(source.filePath)
    const durationMs = probes.get(sourceId)?.durationMs
    if (!words || durationMs === undefined) throw new ReviewError(`${source.label} is not transcribed yet; open the editor and wait for it`, 409)
    return { label: source.label, words, durationMs }
  }
  return { slug, revision: saved?.revision ?? 0, edit, limits, recording }
}

// Lines break at pauses, sentence ends, false starts ("brand-") and every 30 words, so retakes line up.
function scriptText({ edit, recording }: ReturnType<typeof currentEdit>): string {
  return edit.sections.map((section, i) => {
    const { label, words, durationMs } = recording(section.sourceId)
    const lines: string[] = []
    let line: string[] = []
    for (const token of tokensOf(words, durationMs)) {
      const text = token.gap ? `(${token.text})` : `${token.word}:${wordText(edit, section.sourceId, token.word, token.text)}`
      line.push(isKept(section.clips, token) ? text : `[${text}]`)
      if (token.gap || /[.?!-]$/.test(token.text) || line.length >= 30) { lines.push(line.join(' ')); line = [] }
    }
    if (line.length) lines.push(line.join(' '))
    return `## section ${i}: ${label}\n${lines.join('\n')}`
  }).join('\n\n')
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
  const edit: Edit = saved?.edit ?? withDefaults({ sections: first && firstMs ? [{ sourceId: first.id, clips: fullClip(firstMs) }] : [], overlays: [] })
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
    captions: { ...edit.captions, cues: editCues(media, sources, edit) },
    corrections: edit.corrections,
  }
}
