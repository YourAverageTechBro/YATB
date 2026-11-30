import { ReviewError } from './domain.ts'
import { MIN_CLIP_MS, clipIndexAt, editedDurationMs, editedToSource, normalize, playableSource, sourceToEdited, type Clip } from './edl.ts'

// A project's edit is always made of its original recordings. Each script section plays kept clips (source ms, sorted) of one
// source; sections play in order. Overlays sit on top, placed in edited time.
export type SourceKind = 'video' | 'image'
export type Source = Readonly<{ id: string; projectSlug: string; filePath: string; label: string; kind: SourceKind; createdAt: number }>
export type Section = Readonly<{ sourceId: string; clips: readonly Clip[] }>
// Fractions of the output frame: top-left corner and width. Height follows the content's aspect ratio.
export type Box = Readonly<{ x: number; y: number; w: number }>
export type OverlayContent = Readonly<{ kind: 'media'; sourceId: string; offsetMs: number }> | Readonly<{ kind: 'text'; text: string }>
export type Overlay = Readonly<{ id: string; atMs: number; durationMs: number; box: Box; content: OverlayContent }>
export type Edit = Readonly<{ sections: readonly Section[]; overlays: readonly Overlay[] }>
export type EditRevision = Readonly<{ projectSlug: string; revision: number; edit: Edit; createdAt: number }>
export type Pos = Readonly<{ section: number; sourceMs: number }>
export type PlacedClip = Clip & Readonly<{ section: number; index: number; sourceId: string; atMs: number }>

export const MAX_TEXT_LENGTH = 500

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

export function removeSection(edit: Edit, section: number): Edit {
  return { ...edit, sections: edit.sections.filter((_, i) => i !== section) }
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

function parseOverlay(value: unknown, sources: SourceLimits): Overlay {
  const o = (value ?? {}) as Record<string, unknown>
  const box = (o.box ?? {}) as Record<string, unknown>
  const content = (o.content ?? {}) as Record<string, unknown>
  if (typeof o.id !== 'string' || !/^[\w-]{1,64}$/.test(o.id)) throw new ReviewError('overlay id must be 1-64 word characters')
  const atMs = Math.max(0, Math.round(finite(o.atMs, 'overlay atMs')))
  let durationMs = Math.round(finite(o.durationMs, 'overlay durationMs'))
  const parsedBox = { x: finite(box.x, 'box.x'), y: finite(box.y, 'box.y'), w: finite(box.w, 'box.w') }
  if (parsedBox.w < 0.02 || parsedBox.w > 4 || Math.abs(parsedBox.x) > 4 || Math.abs(parsedBox.y) > 4) throw new ReviewError('overlay box is out of range')
  let parsed: OverlayContent
  if (content.kind === 'text') {
    const text = typeof content.text === 'string' ? content.text.trim() : ''
    if (!text || text.length > MAX_TEXT_LENGTH) throw new ReviewError(`overlay text must be 1 to ${MAX_TEXT_LENGTH} characters`)
    parsed = { kind: 'text', text }
  } else if (content.kind === 'media') {
    const source = typeof content.sourceId === 'string' ? sources.get(content.sourceId) : undefined
    if (!source) throw new ReviewError('overlay media must be one of the project sources')
    const offsetMs = Math.max(0, Math.round(finite(content.offsetMs, 'overlay offsetMs')))
    if (source.kind === 'video') durationMs = Math.min(durationMs, source.durationMs - offsetMs)
    parsed = { kind: 'media', sourceId: String(content.sourceId), offsetMs }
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
  return { sections, overlays: value.overlays.map((o) => parseOverlay(o, sources)) }
}
