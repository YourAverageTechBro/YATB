import { ReviewError } from './domain.ts'
import { MIN_CLIP_MS, clipIndexAt, editedDurationMs, editedToSource, isKept, normalize, playableSource, sourceToEdited, type Clip, type Probe, type Rect, type Word } from './edl.ts'

// A project's edit is always made of its original recordings. Each script section plays kept clips (source ms, sorted) of one
// source; sections play in order. Overlays sit on top, placed in edited time.
export type SourceKind = 'video' | 'image'
export type Source = Readonly<{ id: string; projectSlug: string; filePath: string; label: string; kind: SourceKind; createdAt: number }>
export type Section = Readonly<{ sourceId: string; clips: readonly Clip[] }>
// Fractions of the output frame: top-left corner and width. Height follows the content's aspect ratio.
export type Box = Readonly<{ x: number; y: number; w: number }>
// `speed` plays a video overlay faster or slower (2 = twice as fast); absent means 1.
export type OverlayContent = Readonly<{ kind: 'media'; sourceId: string; offsetMs: number; speed?: number }> | Readonly<{ kind: 'text'; text: string }>
export type Overlay = Readonly<{ id: string; atMs: number; durationMs: number; box: Box; content: OverlayContent }>
// Captions are always the edit's own transcript: the kept words, with Thomas's text corrections, in a box he can move.
export type Captions = Readonly<{ on: boolean; box: Box }>
// Corrected text per recording, keyed by word index in that recording's transcript. An empty string hides the word.
export type Corrections = Readonly<Record<string, Readonly<Record<string, string>>>>
export const MIN_SPEED = 0.25, MAX_SPEED = 32
export const ASPECTS = ['auto', '9:16', '16:9', '1:1'] as const
export type Aspect = (typeof ASPECTS)[number]
// The output frame. 'auto' follows the first recording's picture without its black bars. `video` places the recordings on it;
// null means each recording's picture fills the frame, centered.
export type Frame = Readonly<{ aspect: Aspect; video: Box | null }>
export type Edit = Readonly<{ sections: readonly Section[]; overlays: readonly Overlay[]; captions: Captions; corrections: Corrections; frame: Frame }>
export type Cue = Readonly<{ atMs: number; endMs: number; text: string }>
export type EditRevision = Readonly<{ projectSlug: string; revision: number; edit: Edit; createdAt: number }>
export type Pos = Readonly<{ section: number; sourceMs: number }>
export type PlacedClip = Clip & Readonly<{ section: number; index: number; sourceId: string; atMs: number }>

export const MAX_TEXT_LENGTH = 500
export const DEFAULT_CAPTIONS: Captions = { on: true, box: { x: 0.08, y: 0.7, w: 0.84 } }
export const DEFAULT_FRAME: Frame = { aspect: 'auto', video: null }
export const MAX_VIDEO_SCALE = 4
const CUE_WORDS = 4
const CUE_CHARS = 24
const CUE_GAP_MS = 500
const CUE_HOLD_MS = 400
const MAX_CORRECTION = 200

// Edits saved before captions existed lack the newer fields.
export function withDefaults(edit: Pick<Edit, 'sections' | 'overlays'> & Partial<Edit>): Edit {
  return { sections: edit.sections, overlays: edit.overlays, captions: edit.captions ?? DEFAULT_CAPTIONS, corrections: edit.corrections ?? {}, frame: edit.frame ?? DEFAULT_FRAME }
}

export const evenPx = (n: number) => Math.max(2, Math.round(n / 2) * 2)
const pictureOf = (probe: Probe): Rect => probe.picture ?? { x: 0, y: 0, w: probe.width, h: probe.height }

// Output pixels. A recording that fills its own frame keeps its size; any other shape gets a 1080-pixel short side.
export function canvasSize(frame: Frame, first: Probe): { width: number; height: number } {
  const picture = pictureOf(first)
  if (frame.aspect === 'auto' && picture.w === first.width && picture.h === first.height) return { width: first.width, height: first.height }
  // A detected picture is a few pixels off its intended shape (608x1080 for 9:16), so it snaps to a standard shape within 1%.
  const exact = frame.aspect === 'auto' ? picture.w / picture.h : (([a, b]) => a! / b!)(frame.aspect.split(':').map(Number))
  const ratio = [9 / 16, 4 / 5, 3 / 4, 1, 4 / 3, 16 / 9].find((r) => Math.abs(exact / r - 1) < 0.01) ?? exact
  return ratio < 1 ? { width: 1080, height: evenPx(1080 / ratio) } : { width: evenPx(1080 * ratio), height: 1080 }
}

// Where a recording sits on the canvas, as fractions of it; its height follows the recording's aspect ratio.
export function videoBox(frame: Frame, canvas: { width: number; height: number }, probe: Probe): Box {
  if (frame.video) return frame.video
  const picture = pictureOf(probe)
  const scale = Math.max(canvas.width / picture.w, canvas.height / picture.h)
  return {
    x: (canvas.width / 2 - (picture.x + picture.w / 2) * scale) / canvas.width,
    y: (canvas.height / 2 - (picture.y + picture.h / 2) * scale) / canvas.height,
    w: Math.min(MAX_VIDEO_SCALE, (probe.width * scale) / canvas.width),
  }
}

// The video at a new width, about the same center, so zooming keeps the subject where it was.
export function resizeVideo(box: Box, w: number, canvas: { width: number; height: number }, probe: Probe): Box {
  const height = (width: number) => (width * canvas.width * probe.height) / probe.width / canvas.height
  const next = Math.max(0.05, Math.min(MAX_VIDEO_SCALE, w))
  return { x: box.x + (box.w - next) / 2, y: box.y + (height(box.w) - height(next)) / 2, w: next }
}

// The part of a recording that lands on the canvas (`crop`, source pixels) and where it lands (`at`, canvas pixels), in even
// pixels for yuv420. Null when the recording is moved entirely off the canvas.
export function placement(box: Box, canvas: { width: number; height: number }, probe: Probe): { crop: Rect; at: Rect } | null {
  const scale = (box.w * canvas.width) / probe.width
  const left = box.x * canvas.width
  const top = box.y * canvas.height
  const x0 = Math.max(0, left), y0 = Math.max(0, top)
  const x1 = Math.min(canvas.width, left + probe.width * scale), y1 = Math.min(canvas.height, top + probe.height * scale)
  if (x1 - x0 < 2 || y1 - y0 < 2) return null
  const even = (n: number) => Math.round(n / 2) * 2
  const atX = Math.min(even(x0), canvas.width - 2), atY = Math.min(even(y0), canvas.height - 2)
  const at = { x: atX, y: atY, w: Math.max(2, Math.min(canvas.width - atX, even(x1 - x0))), h: Math.max(2, Math.min(canvas.height - atY, even(y1 - y0))) }
  const cropX = Math.min(even((x0 - left) / scale), probe.width - 2), cropY = Math.min(even((y0 - top) / scale), probe.height - 2)
  const crop = { x: cropX, y: cropY, w: Math.max(2, Math.min(probe.width - cropX, even((x1 - x0) / scale))), h: Math.max(2, Math.min(probe.height - cropY, even((y1 - y0) / scale))) }
  return { crop, at }
}

export function wordText(edit: Edit, sourceId: string, index: number, original: string): string {
  return edit.corrections[sourceId]?.[String(index)] ?? original
}

// Replaces the text of a run of words. Equal word counts map one to one; otherwise the first word takes the whole text and the
// rest go blank, so timing stays with the recording.
export function correct(edit: Edit, sourceId: string, indices: readonly number[], text: string): Edit {
  const replacement = text.trim().split(/\s+/).filter(Boolean)
  const next = { ...(edit.corrections[sourceId] ?? {}) }
  indices.forEach((index, k) => {
    next[String(index)] = replacement.length === indices.length ? replacement[k]! : k === 0 ? replacement.join(' ') : ''
  })
  return { ...edit, corrections: { ...edit.corrections, [sourceId]: next } }
}

// The kept words of every section in edited time, grouped into short caption lines that break at punctuation and pauses.
export function captionCues(edit: Edit, words: ReadonlyMap<string, readonly Word[]>): Cue[] {
  const starts = sectionStarts(edit)
  const cues: { atMs: number; endMs: number; words: string[] }[] = []
  edit.sections.forEach((section, s) => {
    let open: (typeof cues)[number] | null = null
    for (const [index, word] of (words.get(section.sourceId) ?? []).entries()) {
      if (!isKept(section.clips, word)) continue
      const text = wordText(edit, section.sourceId, index, word.text).trim()
      if (!text) continue
      const atMs = starts[s]! + sourceToEdited(section.clips, word.startMs)
      const endMs = Math.max(atMs + 1, starts[s]! + sourceToEdited(section.clips, word.endMs))
      const full = open && (open.words.length >= CUE_WORDS || open.words.join(' ').length + text.length + 1 > CUE_CHARS || atMs - open.endMs > CUE_GAP_MS)
      if (!open || full) cues.push(open = { atMs, endMs, words: [] })
      open.words.push(text)
      open.endMs = endMs
      if (/[.?!,;:]$/.test(text)) open = null
    }
  })
  return cues.map((cue, i) => {
    const next = cues[i + 1]?.atMs ?? Infinity
    return { atMs: cue.atMs, endMs: Math.min(next, next - cue.endMs < CUE_HOLD_MS ? next : cue.endMs + CUE_HOLD_MS), text: cue.words.join(' ') }
  })
}

export function sectionStarts(edit: Edit): number[] {
  let at = 0
  return edit.sections.map((s) => { const start = at; at += editedDurationMs(s.clips); return start })
}

export function totalMs(edit: Edit): number {
  return edit.sections.reduce((sum, s) => sum + editedDurationMs(s.clips), 0)
}

export function placedClips(edit: Edit): PlacedClip[] {
  const starts = sectionStarts(edit)
  return edit.sections.flatMap((s, section) => {
    let at = starts[section]!
    return s.clips.map((c, index) => { const placed = { ...c, section, index, sourceId: s.sourceId, atMs: at }; at += c.endMs - c.startMs; return placed })
  })
}

export function editedAt(edit: Edit, pos: Pos): number {
  const section = edit.sections[pos.section]
  return section ? sectionStarts(edit)[pos.section]! + sourceToEdited(section.clips, pos.sourceMs) : 0
}

// Past the end lands on the last kept frame.
export function positionAt(edit: Edit, editedMs: number): Pos {
  let remaining = Math.max(0, editedMs)
  for (const [section, s] of edit.sections.entries()) {
    const length = editedDurationMs(s.clips)
    if (remaining < length) return { section, sourceMs: editedToSource(s.clips, remaining) }
    remaining -= length
  }
  const last = edit.sections.length - 1
  return { section: Math.max(0, last), sourceMs: edit.sections[last]?.clips.at(-1)?.endMs ?? 0 }
}

// Where playback from `pos` continues: inside a clip it stays, inside a cut it jumps ahead, past a section it moves to the next one.
export function nextPlayable(edit: Edit, pos: Pos): Pos | null {
  for (let section = Math.max(0, pos.section); section < edit.sections.length; section++) {
    const at = playableSource(edit.sections[section]!.clips, section === pos.section ? pos.sourceMs : -1)
    if (at !== null) return { section, sourceMs: at }
  }
  return null
}

// Where a moment of a recording plays in this edit, preferring a section that keeps it. A cut moment maps to its cut point.
export function locate(edit: Edit, sourceId: string, sourceMs: number): number | null {
  const starts = sectionStarts(edit)
  const candidates = edit.sections.flatMap((s, i) => (s.sourceId === sourceId ? [i] : []))
  const best = candidates.find((i) => clipIndexAt(edit.sections[i]!.clips, sourceMs) >= 0) ?? candidates[0]
  return best === undefined ? null : starts[best]! + sourceToEdited(edit.sections[best]!.clips, sourceMs)
}

// A section whose last clip is removed leaves the script.
export function withClips(edit: Edit, section: number, clips: readonly Clip[]): Edit {
  return { ...edit, sections: clips.length === 0 ? edit.sections.filter((_, i) => i !== section) : edit.sections.map((s, i) => (i === section ? { ...s, clips } : s)) }
}

export function insertSection(edit: Edit, at: number, section: Section): Edit {
  const sections = [...edit.sections]
  sections.splice(Math.max(0, Math.min(sections.length, at)), 0, section)
  return { ...edit, sections }
}

export function moveSection(edit: Edit, from: number, to: number): Edit {
  if (to < 0 || to >= edit.sections.length || from === to) return edit
  const sections = [...edit.sections]
  const [moved] = sections.splice(from, 1)
  sections.splice(to, 0, moved!)
  return { ...edit, sections }
}

export function upsertOverlay(edit: Edit, overlay: Overlay): Edit {
  const exists = edit.overlays.some((o) => o.id === overlay.id)
  return { ...edit, overlays: exists ? edit.overlays.map((o) => (o.id === overlay.id ? overlay : o)) : [...edit.overlays, overlay] }
}

export function removeOverlay(edit: Edit, id: string): Edit {
  return { ...edit, overlays: edit.overlays.filter((o) => o.id !== id) }
}

export function activeOverlays(edit: Edit, editedMs: number): Overlay[] {
  return edit.overlays.filter((o) => editedMs >= o.atMs && editedMs < o.atMs + o.durationMs)
}

type SourceLimits = ReadonlyMap<string, Readonly<{ kind: SourceKind; durationMs: number }>>

function finite(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ReviewError(`${name} must be a finite number`)
  return value
}

function parseBox(value: unknown): Box {
  const box = (value ?? {}) as Record<string, unknown>
  const parsed = { x: finite(box.x, 'box.x'), y: finite(box.y, 'box.y'), w: finite(box.w, 'box.w') }
  if (parsed.w < 0.02 || parsed.w > 4 || Math.abs(parsed.x) > 4 || Math.abs(parsed.y) > 4) throw new ReviewError('box is out of range')
  return parsed
}

function parseCorrections(value: unknown, sources: SourceLimits): Corrections {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null) throw new ReviewError('corrections must be an object')
  let count = 0
  return Object.fromEntries(Object.entries(value).map(([sourceId, words]) => {
    if (!sources.has(sourceId) || typeof words !== 'object' || words === null) throw new ReviewError('corrections must be keyed by project sources')
    return [sourceId, Object.fromEntries(Object.entries(words).map(([index, text]) => {
      if (!/^\d{1,6}$/.test(index) || typeof text !== 'string' || text.length > MAX_CORRECTION || ++count > 20_000) throw new ReviewError('each correction maps a word index to at most 200 characters')
      return [index, text.trim()]
    }))]
  }))
}

function parseOverlay(value: unknown, sources: SourceLimits): Overlay {
  const o = (value ?? {}) as Record<string, unknown>
  const content = (o.content ?? {}) as Record<string, unknown>
  if (typeof o.id !== 'string' || !/^[\w-]{1,64}$/.test(o.id)) throw new ReviewError('overlay id must be 1-64 word characters')
  const atMs = Math.max(0, Math.round(finite(o.atMs, 'overlay atMs')))
  let durationMs = Math.round(finite(o.durationMs, 'overlay durationMs'))
  const parsedBox = parseBox(o.box)
  let parsed: OverlayContent
  if (content.kind === 'text') {
    const text = typeof content.text === 'string' ? content.text.trim() : ''
    if (!text || text.length > MAX_TEXT_LENGTH) throw new ReviewError(`overlay text must be 1 to ${MAX_TEXT_LENGTH} characters`)
    parsed = { kind: 'text', text }
  } else if (content.kind === 'media') {
    const source = typeof content.sourceId === 'string' ? sources.get(content.sourceId) : undefined
    if (!source) throw new ReviewError('overlay media must be one of the project sources')
    const offsetMs = Math.max(0, Math.round(finite(content.offsetMs, 'overlay offsetMs')))
    const speed = content.speed === undefined ? 1 : Math.max(MIN_SPEED, Math.min(MAX_SPEED, finite(content.speed, 'overlay speed')))
    if (source.kind === 'video') durationMs = Math.min(durationMs, (source.durationMs - offsetMs) / speed)
    parsed = { kind: 'media', sourceId: String(content.sourceId), offsetMs, ...(speed === 1 ? {} : { speed }) }
  } else throw new ReviewError("overlay content.kind must be 'media' or 'text'")
  if (durationMs < MIN_CLIP_MS) throw new ReviewError('overlay is shorter than a frame')
  return { id: o.id, atMs, durationMs, box: parsedBox, content: parsed }
}

// The trust boundary for edits from the browser: every source must belong to the project, and clips are clamped to its media.
export function parseEdit(input: unknown, sources: SourceLimits): Edit {
  const value = (input ?? {}) as Record<string, unknown>
  if (!Array.isArray(value.sections) || value.sections.length > 200) throw new ReviewError('edit.sections must be an array of at most 200 sections')
  if (!Array.isArray(value.overlays) || value.overlays.length > 500) throw new ReviewError('edit.overlays must be an array of at most 500 overlays')
  const sections = value.sections.map((raw) => {
    const s = (raw ?? {}) as Record<string, unknown>
    const source = typeof s.sourceId === 'string' ? sources.get(s.sourceId) : undefined
    if (!source || source.kind !== 'video') throw new ReviewError('every script section must use a video source of this project')
    if (!Array.isArray(s.clips) || s.clips.length > 5000) throw new ReviewError('section clips must be an array of at most 5000 clips')
    const clips = normalize(s.clips.map((c) => {
      const clip = (c ?? {}) as Record<string, unknown>
      const startMs = finite(clip.startMs, 'clip startMs')
      const endMs = finite(clip.endMs, 'clip endMs')
      if (endMs <= startMs) throw new ReviewError('each clip needs startMs < endMs')
      return { startMs, endMs }
    }), source.durationMs)
    return { sourceId: String(s.sourceId), clips }
  }).filter((s) => s.clips.length > 0)
  if (sections.length === 0) throw new ReviewError('an edit must keep at least one clip')
  const captions = (value.captions ?? DEFAULT_CAPTIONS) as Record<string, unknown>
  if (typeof captions.on !== 'boolean') throw new ReviewError('captions.on must be true or false')
  const frame = (value.frame ?? DEFAULT_FRAME) as Record<string, unknown>
  if (!ASPECTS.includes(frame.aspect as Aspect)) throw new ReviewError(`frame.aspect must be one of ${ASPECTS.join(', ')}`)
  return {
    sections, overlays: value.overlays.map((o) => parseOverlay(o, sources)),
    captions: { on: captions.on, box: parseBox(captions.box) }, corrections: parseCorrections(value.corrections, sources),
    frame: { aspect: frame.aspect as Aspect, video: frame.video == null ? null : parseBox(frame.video) },
  }
}
