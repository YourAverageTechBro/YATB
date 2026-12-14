import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ReviewError } from '../shared/domain.ts'
import { canvasSize, captionCues, evenPx, placement, videoBox, type Cue, type Edit, type Frame, type Source, type SourceKind } from '../shared/edit.ts'
import type { Clip, Job, Peaks, Probe, Rect, Word } from '../shared/edl.ts'

const run = promisify(execFile)
// A disfluent, punctuated prompt keeps whisper verbatim (false starts, repeats) while restoring casing and punctuation.
const WHISPER_PROMPT = 'Um, so, uh, I- I think, like, the the thing is... Yeah. So, um, okay.'


// Bump the version when Probe gains fields, so older cached probes are re-read.
export const PROBE_CACHE = 'probe-v3.json'
const PEAKS_PER_SECOND = 100
const PEAK_SAMPLE_RATE = 8000
// Overlap at each join; the outgoing clip's audio runs this much long so the crossfade costs no duration.
const CROSSFADE_S = 0.012

export function cacheKey(file: string): string {
  const { size, mtimeMs } = statSync(file)
  return createHash('sha1').update(`${file}\0${size}\0${mtimeMs}`).digest('hex').slice(0, 16)
}

// Refuses a file ffprobe cannot read as video or an image before it becomes a source, so one bad import cannot break a project.
export function assertMedia(file: string): void {
  let streams = ''
  try { streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { encoding: 'utf8' }) } catch { /* reported below */ }
  if (!streams.split('\n').includes('video')) throw new ReviewError(`${file} is not a video or image ffprobe can read`, 422)
}

// The picture inside black bars (an OBS canvas around a phone-shaped camera, say), from cropdetect at three moments. Their union
// is kept, so one dark frame cannot crop real picture away. Undefined when the whole frame is picture or detection fails.
async function detectPicture(file: string, probe: Probe): Promise<Rect | undefined> {
  const rects: Rect[] = []
  for (const at of [0.2, 0.5, 0.8]) {
    try {
      const { stderr } = await run('ffmpeg', ['-hide_banner', '-ss', ((probe.durationMs * at) / 1000).toFixed(3), '-i', file, '-frames:v', '8', '-an', '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-'])
      const m = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].at(-1)
      if (m) rects.push({ w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) })
    } catch { /* an unreadable moment just doesn't vote */ }
  }
  if (rects.length === 0) return undefined
  const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y))
  const w = Math.max(...rects.map((r) => r.x + r.w)) - x, h = Math.max(...rects.map((r) => r.y + r.h)) - y
  // Bars thinner than 2% are noise; a picture under a fifth of the frame is more likely a dark shot than bars.
  if (w * h < probe.width * probe.height * 0.2 || (w > probe.width * 0.98 && h > probe.height * 0.98)) return undefined
  return { x, y, w, h }
}

// The server runs on Thomas's Mac, so it can show Finder's own picker and get back a real path; a browser file input only gives bytes.
export async function pickVideo(): Promise<string | null> {
  if (process.platform !== 'darwin') throw new ReviewError('The file picker needs macOS. Add the video with `npm run review -- source` instead.', 501)
  try {
    const { stdout } = await run('osascript', ['-e', 'activate', '-e', 'POSIX path of (choose file with prompt "Choose a video to edit" of type {"public.movie"})'])
    return stdout.trim()
  } catch (error) {
    if (String((error as { stderr?: unknown }).stderr).includes('-128')) return null // Cancel
    throw error
  }
}

export function whisperModel(): string | undefined {
  if (process.env.YATB_WHISPER_MODEL) return process.env.YATB_WHISPER_MODEL
  // shortcut: scans the usual model folders, set YATB_WHISPER_MODEL once models live somewhere else.
  const dirs = [join(homedir(), '.yatb-review', 'models'), ...safeList(join(homedir(), 'Videos', 'edits')).map((d) => join(homedir(), 'Videos', 'edits', d, 'models'))]
  return dirs.flatMap((d) => safeList(d).filter((f) => /^ggml-.*\.bin$/.test(f)).map((f) => join(d, f)))[0]
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir) } catch { return [] }
}

// whisper-cli with -ml 1 -sow emits one word per segment; a token without a leading space or with no letters belongs to the word before it.
export function wordsFromWhisper(json: unknown): Word[] {
  const segments = (json as { transcription?: { offsets: { from: number; to: number }; text: string }[] }).transcription ?? []
  const words: Word[] = []
  for (const { offsets, text } of segments) {
    const trimmed = text.trim()
    if (!trimmed || /^\[.*\]$/.test(trimmed)) continue
    const last = words.at(-1)
    if (last && (!/^\s/.test(text) || !/[\p{L}\p{N}]/u.test(trimmed))) {
      words[words.length - 1] = { ...last, text: last.text + trimmed, endMs: Math.max(last.endMs, offsets.to) }
      continue
    }
    const startMs = Math.max(offsets.from, last?.startMs ?? 0)
    words.push({ text: trimmed, startMs, endMs: Math.max(startMs, offsets.to) })
  }
  return words
}

export function peaksFromPcm(pcm: Buffer): number[] {
  const window = PEAK_SAMPLE_RATE / PEAKS_PER_SECOND
  const samples = Math.floor(pcm.length / 2)
  const values: number[] = []
  for (let i = 0; i < samples; i += window) {
    let peak = 0
    for (let j = i; j < Math.min(samples, i + window); j++) peak = Math.max(peak, Math.abs(pcm.readInt16LE(j * 2)))
    values.push(Math.round(peak / 327.68))
  }
  return values
}

function snap(ms: number, probe: Probe): number {
  const frameMs = (1000 * probe.fpsDen) / probe.fpsNum
  return Math.round(ms / frameMs) * frameMs
}

export type RenderSource = Readonly<{ filePath: string; kind: SourceKind; probe: Probe }>
export type ExportPlan = Readonly<{ inputs: readonly (readonly string[])[]; filter: string; durationMs: number }>

const s6 = (ms: number) => (ms / 1000).toFixed(6)

// One script section: whole frames on the source's constant-rate grid, scaled into the output frame, with per-clip audio
// crossfaded so joins never click. Returns the section's length after snapping.
function sectionGraph(lines: string[], input: number, clips: readonly Clip[], probe: Probe, out: Probe, frame: Frame, canvas: { width: number; height: number }): number {
  const frameS = probe.fpsDen / probe.fpsNum
  const spans = clips.map((c) => [snap(c.startMs, probe) / 1000, snap(c.endMs, probe) / 1000] as const).filter(([s, e]) => e > s)
  if (spans.length === 0) throw new ReviewError('nothing left to export')
  const eps = frameS / 2
  // ffmpeg's expression parser fails (ENOMEM) past ~95 terms in one flat sum, so the terms are summed as a balanced tree.
  const sum = (terms: readonly string[]): string =>
    terms.length === 1 ? terms[0]! : `(${sum(terms.slice(0, terms.length >> 1))}+${sum(terms.slice(terms.length >> 1))})`
  const select = sum(spans.map(([s, e]) => `gte(t,${(s - eps).toFixed(6)})*lt(t,${(e - eps).toFixed(6)})`))
  const W = evenPx(canvas.width)
  const H = evenPx(canvas.height)
  const refps = probe.fpsNum * out.fpsDen === out.fpsNum * probe.fpsDen ? '' : `,fps=${out.fpsNum}/${out.fpsDen}`
  // Only the part of the recording that shows is cropped and scaled, then padded onto the black canvas where the preview puts it.
  const place = placement(videoBox(frame, canvas, probe), { width: W, height: H }, probe)
  const layout = place
    ? `crop=${place.crop.w}:${place.crop.h}:${place.crop.x}:${place.crop.y},scale=${place.at.w}:${place.at.h},pad=${W}:${H}:${place.at.x}:${place.at.y}:black`
    : `scale=${W}:${H},drawbox=c=black:t=fill`
  lines.push(`[${input}:v]fps=${probe.fpsNum}/${probe.fpsDen},select='${select}',setpts=N/FRAME_RATE/TB${refps},${layout},setsar=1,format=yuv420p[v${input}]`)
  const lengthS = spans.reduce((sum, [s, e]) => sum + e - s, 0)
  const tag = `s${input}`
  if (!probe.hasAudio) {
    lines.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${lengthS.toFixed(6)}[a${input}]`)
    return lengthS * 1000
  }
  const durationS = probe.durationMs / 1000
  const n = spans.length
  lines.push(n === 1 ? `[${input}:a]anull[${tag}as0]` : `[${input}:a]asplit=${n}${spans.map((_, i) => `[${tag}as${i}]`).join('')}`)
  spans.forEach(([s, e], i) => {
    const end = i < n - 1 ? Math.min(durationS, e + CROSSFADE_S) : e
    lines.push(`[${tag}as${i}]atrim=start=${s.toFixed(6)}:end=${end.toFixed(6)},asetpts=PTS-STARTPTS[${tag}a${i}]`)
  })
  let previous = `${tag}a0`
  for (let i = 1; i < n; i++) {
    lines.push(`[${previous}][${tag}a${i}]acrossfade=d=${CROSSFADE_S}:c1=tri:c2=tri[${tag}x${i}]`)
    previous = `${tag}x${i}`
  }
  lines.push(`[${previous}]aformat=sample_rates=48000:channel_layouts=stereo[a${input}]`)
  return lengthS * 1000
}

// An ffconcat playlist of caption images: transparent blank between cues, each cue's image for exactly its time.
export function captionPlaylist(cues: readonly Cue[], durationMs: number, cueFile: (index: number) => string, blankFile: string): string {
  const lines = ['ffconcat version 1.0']
  const show = (file: string, ms: number) => { if (ms > 0) lines.push(`file '${file}'`, `duration ${s6(ms)}`) }
  let at = 0
  cues.forEach((cue, i) => {
    show(blankFile, cue.atMs - at)
    show(cueFile(i), cue.endMs - Math.max(at, cue.atMs))
    at = Math.max(at, cue.endMs)
  })
  show(blankFile, durationMs - at)
  // The concat demuxer drops the last entry's duration unless the file is listed once more.
  lines.push(`file '${blankFile}'`)
  return lines.join('\n') + '\n'
}

// The output takes the edit's frame (see canvasSize) and the first section's rate. Sections play in order; overlays draw on top in list order.
export function exportPlan(edit: Edit, sources: ReadonlyMap<string, RenderSource>, textImages: ReadonlyMap<string, string>, captionPlaylistFile: string | null = null): ExportPlan {
  const source = (id: string) => {
    const found = sources.get(id)
    if (!found) throw new ReviewError(`source ${id} is not in this project`, 422)
    return found
  }
  if (edit.sections.length === 0) throw new ReviewError('nothing left to export')
  const out = source(edit.sections[0]!.sourceId).probe
  const canvas = canvasSize(edit.frame, out)
  const W = evenPx(canvas.width)
  const H = evenPx(canvas.height)
  const inputs: string[][] = []
  const lines: string[] = []
  let durationMs = 0
  for (const section of edit.sections) {
    const { filePath, probe } = source(section.sourceId)
    durationMs += sectionGraph(lines, inputs.push(['-i', filePath]) - 1, section.clips, probe, out, edit.frame, canvas)
  }
  const n = edit.sections.length
  lines.push(`${edit.sections.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${n}:v=1:a=1[base][a]`)
  let base = 'base'
  edit.overlays.forEach((overlay, j) => {
    const width = evenPx(overlay.box.w * W)
    const at = s6(overlay.atMs)
    const media = overlay.content.kind === 'media' ? source(overlay.content.sourceId) : null
    const still = media ? (media.kind === 'image' ? media.filePath : null) : textImages.get(overlay.id)
    if (still === undefined) throw new ReviewError('text overlays need their rendered image; export from the editor', 422)
    const input = still ? inputs.push(['-loop', '1', '-t', s6(overlay.durationMs), '-i', still]) - 1
      // ffmpeg's native VP9 decoder drops alpha; libvpx keeps it, so transparent WebM graphics stay transparent.
      : inputs.push([...(/\.webm$/i.test(media!.filePath) ? ['-c:v', 'libvpx-vp9'] : []), '-i', media!.filePath]) - 1
    const speed = overlay.content.kind === 'media' ? overlay.content.speed ?? 1 : 1
    const trim = still || overlay.content.kind !== 'media' ? '' : `trim=start=${s6(overlay.content.offsetMs)}:duration=${s6(overlay.durationMs * speed)},`
    const pts = speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${speed}`
    lines.push(`[${input}:v]${trim}scale=${width}:-2,format=yuva420p,setpts=${pts}+${at}/TB[o${j}]`)
    const next = j === edit.overlays.length - 1 && !captionPlaylistFile ? 'v' : `ov${j}`
    // repeat, not pass: an overlay's input can end a frame or two before its window does (25fps stills, off-grid cue times),
    // which flashed the graphic off between back-to-back states. `enable` alone decides when it shows.
    lines.push(`[${base}][o${j}]overlay=x=${Math.round(overlay.box.x * W)}:y=${Math.round(overlay.box.y * H)}:eof_action=repeat:enable='between(t,${at},${s6(overlay.atMs + overlay.durationMs)})'[${next}]`)
    base = next
  })
  // Captions draw last, above every overlay.
  if (captionPlaylistFile) {
    const input = inputs.push(['-f', 'concat', '-safe', '0', '-i', captionPlaylistFile]) - 1
    lines.push(`[${input}:v]scale=${evenPx(edit.captions.box.w * W)}:-2,format=yuva420p,setpts=PTS-STARTPTS[cap]`)
    lines.push(`[${base}][cap]overlay=x=${Math.round(edit.captions.box.x * W)}:y=${Math.round(edit.captions.box.y * H)}:eof_action=pass[v]`)
    base = 'v'
  }
  if (base === 'base') lines.push('[base]null[v]')
  return { inputs, filter: lines.join(';\n'), durationMs }
}

export function exportDir(slug: string, fallbackRoot: string): string {
  if (process.env.YATB_REVIEW_EXPORT_DIR) return process.env.YATB_REVIEW_EXPORT_DIR
  const edit = join(homedir(), 'Videos', 'edits', slug)
  return existsSync(edit) ? join(edit, 'review-exports') : join(fallbackRoot, 'exports', slug)
}

export type Media = ReturnType<typeof createMedia>

// The cues for an edit from the cached transcripts; the browser renders one caption image per cue, in this order.
export function editCues(media: Media, sources: readonly Source[], edit: Edit): Cue[] {
  if (!edit.captions.on) return []
  const words = new Map(sources.flatMap((s) => { const w = media.cachedWords(s.filePath); return w ? [[s.id, w] as const] : [] }))
  return captionCues(edit, words)
}

export function createMedia(root: string) {
  const running = new Map<string, Promise<unknown>>()
  // One whisper at a time: warming every recording at startup must not start a dozen transcriptions at once.
  let whisperQueue: Promise<unknown> = Promise.resolve()
  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const next = whisperQueue.then(work)
    whisperQueue = next.catch(() => {})
    return next
  }
  const failures = new Map<string, string>()

  function dirFor(file: string): string {
    const dir = join(root, 'cache', cacheKey(file))
    mkdirSync(dir, { recursive: true })
    return dir
  }

  function cached<T>(file: string, name: string, compute: (dir: string) => Promise<T>): Job<T> {
    const dir = dirFor(file)
    const path = join(dir, name)
    if (existsSync(path)) return { status: 'ready', value: JSON.parse(readFileSync(path, 'utf8')) as T }
    const failure = failures.get(path)
    if (failure) return { status: 'failed', error: failure }
    if (!running.has(path)) {
      running.set(path, compute(dir)
        .then((value) => writeFileSync(path, JSON.stringify(value)))
        .catch((error: unknown) => failures.set(path, error instanceof Error ? error.message : String(error)))
        .finally(() => running.delete(path)))
    }
    return { status: 'pending' }
  }

  function readCache<T>(file: string, name: string): T | undefined {
    try { return JSON.parse(readFileSync(join(root, 'cache', cacheKey(file), name), 'utf8')) as T } catch { return undefined }
  }

  async function probe(file: string): Promise<Probe> {
    const path = join(dirFor(file), PROBE_CACHE)
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as Probe
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,avg_frame_rate,width,height:stream_side_data=rotation', '-of', 'json', file])
    const info = JSON.parse(stdout) as { format: { duration?: string }; streams: { codec_type: string; avg_frame_rate: string; width?: number; height?: number; side_data_list?: { rotation?: number }[] }[] }
    const video = info.streams.find((s) => s.codec_type === 'video')
    if (!video) throw new ReviewError(`${file} has no video or image stream`, 422)
    const [num, den] = video.avg_frame_rate.split('/').map(Number)
    const turned = Math.abs(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90
    const duration = Number(info.format.duration)
    const result: Probe = {
      durationMs: Number.isFinite(duration) ? Math.round(duration * 1000) : 0,
      fpsNum: num && den ? num : 30, fpsDen: num && den ? den : 1,
      hasAudio: info.streams.some((s) => s.codec_type === 'audio'),
      width: (turned ? video.height : video.width) ?? 1080, height: (turned ? video.width : video.height) ?? 1920,
    }
    const picture = result.durationMs > 0 ? await detectPicture(file, result) : undefined
    const final = picture ? { ...result, picture } : result
    writeFileSync(path, JSON.stringify(final))
    return final
  }

  function transcribe(file: string): Job<Word[]> {
    return cached(file, 'words.json', (dir) => oneAtATime(async () => {
      const model = whisperModel()
      if (!model) throw new Error('No whisper model found. Put a ggml-*.bin in ~/.yatb-review/models or set YATB_WHISPER_MODEL.')
      const wav = join(dir, 'a16k.wav')
      await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav])
      await run('whisper-cli', ['-m', model, '-f', wav, '-ml', '1', '-sow', '-oj', '-of', join(dir, 'whisper'), '-np', '--prompt', WHISPER_PROMPT], { maxBuffer: 64 * 1024 * 1024 })
      unlinkSync(wav)
      return wordsFromWhisper(JSON.parse(readFileSync(join(dir, 'whisper.json'), 'utf8')))
    }))
  }

  function peaks(file: string): Job<Peaks> {
    return cached(file, 'peaks.json', async () => {
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(PEAK_SAMPLE_RATE), '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024 })
      return { perSecond: PEAKS_PER_SECOND, values: peaksFromPcm(stdout) }
    })
  }

  return {
    probe,
    transcribe,
    peaks,
    // Transcribes and measures a recording now, so its editor opens ready. Files without audio only need the probe.
    async prepare(file: string): Promise<{ words: Job<Word[]> | null; peaks: Job<Peaks> | null }> {
      const info = await probe(file)
      if (!info.hasAudio) return { words: null, peaks: null }
      for (;;) {
        const result = { words: transcribe(file), peaks: peaks(file) }
        if (result.words.status !== 'pending' && result.peaks.status !== 'pending') return result
        await new Promise((done) => setTimeout(done, 500))
      }
    },
    cachedWords: (file: string) => readCache<Word[]>(file, 'words.json'),
    cachedProbe: (file: string) => readCache<Probe>(file, PROBE_CACHE),
    // Writes to a temporary name and hard-links into place, so an existing render is never overwritten.
    async render(input: { plan: ExportPlan; outDir: string; name: string; onProgress: (fraction: number) => void }): Promise<string> {
      mkdirSync(input.outDir, { recursive: true })
      mkdirSync(join(root, 'cache'), { recursive: true })
      const partial = join(input.outDir, `.partial-${randomUUID()}.mp4`)
      const script = join(root, 'cache', `export-${randomUUID()}.filter`)
      writeFileSync(script, input.plan.filter)
      const totalUs = input.plan.durationMs * 1000
      const args = ['-v', 'error', '-y', ...input.plan.inputs.flat(), '-/filter_complex', script, '-map', '[v]', '-map', '[a]', '-c:a', 'aac', '-b:a', '192k',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-t', s6(input.plan.durationMs), '-progress', 'pipe:1', '-nostats', partial]
      try {
        await new Promise<void>((done, fail) => {
          const child = spawn('ffmpeg', args)
          let stderr = ''
          child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000) })
          child.stdout.on('data', (chunk: Buffer) => {
            const match = /out_time_us=(\d+)/.exec(chunk.toString())
            if (match && totalUs > 0) input.onProgress(Math.min(1, Number(match[1]) / totalUs))
          })
          child.on('error', fail)
          child.on('close', (code) => (code === 0 ? done() : fail(new Error(`ffmpeg exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' ')}`))))
        })
        const final = join(input.outDir, input.name)
        linkSync(partial, final)
        return final
      } finally {
        for (const path of [partial, script]) try { unlinkSync(path) } catch { /* already gone */ }
      }
    },
  }
}
