import { ReviewError } from './domain.ts'

// All times are milliseconds in the source draft. Clips are sorted and never overlap; touching clips are a blade split.
export type Span = Readonly<{ startMs: number; endMs: number }>
export type Clip = Span
export type Word = Span & Readonly<{ text: string }>
export type Edge = 'start' | 'end'
export type Probe = Readonly<{ durationMs: number; fpsNum: number; fpsDen: number; hasAudio: boolean }>
export type Peaks = Readonly<{ perSecond: number; values: readonly number[] }>
export type Job<T> = Readonly<{ status: 'pending' } | { status: 'ready'; value: T } | { status: 'failed'; error: string }>
export type Analysis = Readonly<{ probe: Probe; words: Job<Word[]>; peaks: Job<Peaks> }>
export type ExportJob = Readonly<{ status: 'running'; progress: number } | { status: 'done'; version: number; file: string } | { status: 'failed'; error: string }>
export type EdlRevision = Readonly<{ draftId: string; revision: number; clips: readonly Clip[]; createdAt: number }>

// Shorter than one frame at 30 fps, which neither playback nor export can show.
export const MIN_CLIP_MS = 34

export function fullClip(durationMs: number): Clip[] {
  return durationMs > 0 ? [{ startMs: 0, endMs: durationMs }] : []
}

export function normalize(clips: readonly Span[], durationMs: number): Clip[] {
  const sorted = clips
    .map((c) => ({ startMs: Math.max(0, Math.round(c.startMs)), endMs: Math.min(durationMs, Math.round(c.endMs)) }))
    .filter((c) => c.endMs > c.startMs)
    .sort((a, b) => a.startMs - b.startMs)
  const merged: Clip[] = []
  for (const clip of sorted) {
    const last = merged.at(-1)
    if (last && clip.startMs < last.endMs) merged[merged.length - 1] = { startMs: last.startMs, endMs: Math.max(last.endMs, clip.endMs) }
    else merged.push(clip)
  }
  return merged.filter((c) => c.endMs - c.startMs >= MIN_CLIP_MS)
}

export function cut(clips: readonly Clip[], span: Span, durationMs: number): Clip[] {
  return normalize(clips.flatMap((c) => [
    { startMs: c.startMs, endMs: Math.min(c.endMs, span.startMs) },
    { startMs: Math.max(c.startMs, span.endMs), endMs: c.endMs },
  ]), durationMs)
}

// Restored media joins the clips it touches, so restoring a cut heals it into one clip.
export function restore(clips: readonly Clip[], span: Span, durationMs: number): Clip[] {
  const apart = (c: Clip) => c.endMs < span.startMs || c.startMs > span.endMs
  const joined = [span, ...clips.filter((c) => !apart(c))]
  const healed = { startMs: Math.min(...joined.map((c) => c.startMs)), endMs: Math.max(...joined.map((c) => c.endMs)) }
  return normalize([...clips.filter(apart), healed], durationMs)
}

// Edges move only into the gap beside the clip; extending until it meets a neighbour merges the two. Shrinking past the other edge removes the clip.
export function trim(clips: readonly Clip[], index: number, edge: Edge, toMs: number, durationMs: number): Clip[] {
  const clip = clips[index]
  if (!clip) return [...clips]
  const neighbour = edge === 'start' ? clips[index - 1] : clips[index + 1]
  const lo = edge === 'start' ? (neighbour?.endMs ?? 0) : clip.startMs
  const hi = edge === 'end' ? (neighbour?.startMs ?? durationMs) : clip.endMs
  const at = Math.max(lo, Math.min(hi, toMs))
  const moved = at !== (edge === 'start' ? clip.startMs : clip.endMs)
  const meets = moved && neighbour !== undefined && at === (edge === 'start' ? neighbour.endMs : neighbour.startMs)
  const next = edge === 'start'
    ? { startMs: meets ? neighbour!.startMs : at, endMs: clip.endMs }
    : { startMs: clip.startMs, endMs: meets ? neighbour!.endMs : at }
  return normalize(clips.filter((c) => !meets || c !== neighbour).map((c) => (c === clip ? next : c)), durationMs)
}

// Blade: splits the clip under `sourceMs` into two touching clips, unless either half would be shorter than a frame.
export function split(clips: readonly Clip[], sourceMs: number): Clip[] {
  const index = clipIndexAt(clips, sourceMs)
  const clip = clips[index]
  const at = Math.round(sourceMs)
  if (!clip || at - clip.startMs < MIN_CLIP_MS || clip.endMs - at < MIN_CLIP_MS) return [...clips]
  return [...clips.slice(0, index), { startMs: clip.startMs, endMs: at }, { startMs: at, endMs: clip.endMs }, ...clips.slice(index + 1)]
}

export function removeClip(clips: readonly Clip[], index: number): Clip[] {
  return clips.filter((_, i) => i !== index)
}

// The span a run of words occupies, including the pause after the last word, so cutting a sentence also cuts its trailing gap.
export function wordSpan(words: readonly Word[], first: number, last: number): Span {
  const [a, b] = first <= last ? [first, last] : [last, first]
  return { startMs: words[a]!.startMs, endMs: words[b + 1]?.startMs ?? words[b]!.endMs }
}

function midpoint(span: Span): number {
  return (span.startMs + span.endMs) / 2
}

export function clipIndexAt(clips: readonly Clip[], sourceMs: number): number {
  let lo = 0
  let hi = clips.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const c = clips[mid]!
    if (sourceMs < c.startMs) hi = mid - 1
    else if (sourceMs >= c.endMs) lo = mid + 1
    else return mid
  }
  return -1
}

export function isKept(clips: readonly Clip[], span: Span): boolean {
  return clipIndexAt(clips, midpoint(span)) >= 0
}

export function wordIndexAt(words: readonly Word[], sourceMs: number): number {
  let lo = 0
  let hi = words.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (words[mid]!.startMs <= sourceMs) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  return found >= 0 && sourceMs < (words[found + 1]?.startMs ?? words[found]!.endMs) ? found : -1
}

export function editedDurationMs(clips: readonly Clip[]): number {
  return clips.reduce((sum, c) => sum + c.endMs - c.startMs, 0)
}

export type Placed = Clip & Readonly<{ atMs: number }>
export function layout(clips: readonly Clip[]): Placed[] {
  let atMs = 0
  return clips.map((c) => { const placed = { ...c, atMs }; atMs += c.endMs - c.startMs; return placed })
}

// A source time inside a cut maps to the cut point, where the next clip begins.
export function sourceToEdited(clips: readonly Clip[], sourceMs: number): number {
  let atMs = 0
  for (const c of clips) {
    if (sourceMs < c.startMs) return atMs
    if (sourceMs < c.endMs) return atMs + sourceMs - c.startMs
    atMs += c.endMs - c.startMs
  }
  return atMs
}

export function editedToSource(clips: readonly Clip[], editedMs: number): number {
  let remaining = Math.max(0, editedMs)
  for (const c of clips) {
    const length = c.endMs - c.startMs
    if (remaining < length) return c.startMs + remaining
    remaining -= length
  }
  return clips.at(-1)?.endMs ?? 0
}

// Where playback at `sourceMs` should be: unchanged inside a clip, the next clip's start inside a cut, or null past the end.
export function playableSource(clips: readonly Clip[], sourceMs: number): number | null {
  for (const c of clips) {
    if (sourceMs < c.startMs) return c.startMs
    if (sourceMs < c.endMs) return sourceMs
  }
  return null
}

export function cutsOf(clips: readonly Clip[], durationMs: number): Span[] {
  const cuts: Span[] = []
  let at = 0
  for (const c of clips) {
    if (c.startMs > at) cuts.push({ startMs: at, endMs: c.startMs })
    at = c.endMs
  }
  if (durationMs > at) cuts.push({ startMs: at, endMs: durationMs })
  return cuts
}

export function textIn(words: readonly Word[], span: Span): string {
  return words.filter((w) => midpoint(w) >= span.startMs && midpoint(w) < span.endMs).map((w) => w.text).join(' ')
}

export function parseClips(input: unknown, durationMs: number): Clip[] {
  if (!Array.isArray(input) || input.length > 5000) throw new ReviewError('clips must be an array of at most 5000 {startMs, endMs}')
  const clips = input.map((value) => {
    const c = (value ?? {}) as Record<string, unknown>
    if (typeof c.startMs !== 'number' || typeof c.endMs !== 'number' || !Number.isFinite(c.startMs) || !Number.isFinite(c.endMs) || c.endMs <= c.startMs) {
      throw new ReviewError('each clip needs finite startMs < endMs')
    }
    return { startMs: c.startMs, endMs: c.endMs }
  })
  const normalized = normalize(clips, durationMs)
  if (normalized.length === 0) throw new ReviewError('an edit must keep at least one clip')
  return normalized
}

// Transcript tokens: the words plus every pause long enough to be worth cutting, so dead air is selectable like text.
export type Token = Word & Readonly<{ gap: boolean }>
export const MIN_GAP_MS = 700

export function tokensOf(words: readonly Word[], durationMs: number): Token[] {
  const tokens: Token[] = []
  let at = 0
  const gap = (startMs: number, endMs: number) => {
    if (endMs - startMs >= MIN_GAP_MS) tokens.push({ text: `${((endMs - startMs) / 1000).toFixed(1)}s`, startMs, endMs, gap: true })
  }
  for (const word of words) {
    gap(at, word.startMs)
    tokens.push({ ...word, gap: false })
    at = Math.max(at, word.endMs)
  }
  gap(at, durationMs)
  return tokens
}
