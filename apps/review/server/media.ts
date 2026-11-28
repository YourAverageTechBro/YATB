import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ReviewError } from '../shared/domain.ts'
import type { Analysis, Clip, Job, Peaks, Probe, Word } from '../shared/edl.ts'

const run = promisify(execFile)
// A disfluent, punctuated prompt keeps whisper verbatim (false starts, repeats) while restoring casing and punctuation.
const WHISPER_PROMPT = 'Um, so, uh, I- I think, like, the the thing is... Yeah. So, um, okay.'


const PEAKS_PER_SECOND = 100
const PEAK_SAMPLE_RATE = 8000
// Overlap at each join; the outgoing clip's audio runs this much long so the crossfade costs no duration.
const CROSSFADE_S = 0.012

export function cacheKey(file: string): string {
  const { size, mtimeMs } = statSync(file)
  return createHash('sha1').update(`${file}\0${size}\0${mtimeMs}`).digest('hex').slice(0, 16)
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

// Video keeps whole frames on a constant-rate grid; audio is trimmed per clip and crossfaded so joins never click.
export function exportFilter(clips: readonly Clip[], probe: Probe): string {
  const frameS = probe.fpsDen / probe.fpsNum
  const spans = clips.map((c) => [snap(c.startMs, probe) / 1000, snap(c.endMs, probe) / 1000] as const).filter(([s, e]) => e > s)
  if (spans.length === 0) throw new ReviewError('nothing left to export')
  const eps = frameS / 2
  const select = spans.map(([s, e]) => `gte(t,${(s - eps).toFixed(6)})*lt(t,${(e - eps).toFixed(6)})`).join('+')
  const lines = [`[0:v]fps=${probe.fpsNum}/${probe.fpsDen},select='${select}',setpts=N/FRAME_RATE/TB[v]`]
  if (!probe.hasAudio) return lines.join(';\n')
  const durationS = probe.durationMs / 1000
  const n = spans.length
  lines.push(n === 1 ? '[0:a]anull[as0]' : `[0:a]asplit=${n}${spans.map((_, i) => `[as${i}]`).join('')}`)
  spans.forEach(([s, e], i) => {
    const end = i < n - 1 ? Math.min(durationS, e + CROSSFADE_S) : e
    lines.push(`[as${i}]atrim=start=${s.toFixed(6)}:end=${end.toFixed(6)},asetpts=PTS-STARTPTS[a${i}]`)
  })
  let previous = 'a0'
  for (let i = 1; i < n; i++) {
    const out = i === n - 1 ? 'a' : `x${i}`
    lines.push(`[${previous}][a${i}]acrossfade=d=${CROSSFADE_S}:c1=tri:c2=tri[${out}]`)
    previous = out
  }
  if (n === 1) lines.push('[a0]anull[a]')
  return lines.join(';\n')
}

export function exportDir(slug: string, fallbackRoot: string): string {
  if (process.env.YATB_REVIEW_EXPORT_DIR) return process.env.YATB_REVIEW_EXPORT_DIR
  const edit = join(homedir(), 'Videos', 'edits', slug)
  return existsSync(edit) ? join(edit, 'review-exports') : join(fallbackRoot, 'exports', slug)
}

export type Media = ReturnType<typeof createMedia>

export function createMedia(root: string) {
  const running = new Map<string, Promise<unknown>>()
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
    const path = join(dirFor(file), 'probe.json')
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as Probe
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,avg_frame_rate', '-of', 'json', file])
    const info = JSON.parse(stdout) as { format: { duration: string }; streams: { codec_type: string; avg_frame_rate: string }[] }
    const video = info.streams.find((s) => s.codec_type === 'video')
    if (!video) throw new ReviewError('draft has no video stream', 422)
    const [num, den] = video.avg_frame_rate.split('/').map(Number)
    const result: Probe = {
      durationMs: Math.round(Number(info.format.duration) * 1000),
      fpsNum: num && den ? num : 30, fpsDen: num && den ? den : 1,
      hasAudio: info.streams.some((s) => s.codec_type === 'audio'),
    }
    writeFileSync(path, JSON.stringify(result))
    return result
  }

  function transcribe(file: string): Job<Word[]> {
    return cached(file, 'words.json', async (dir) => {
      const model = whisperModel()
      if (!model) throw new Error('No whisper model found. Put a ggml-*.bin in ~/.yatb-review/models or set YATB_WHISPER_MODEL.')
      const wav = join(dir, 'a16k.wav')
      await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav])
      await run('whisper-cli', ['-m', model, '-f', wav, '-ml', '1', '-sow', '-oj', '-of', join(dir, 'whisper'), '-np', '--prompt', WHISPER_PROMPT], { maxBuffer: 64 * 1024 * 1024 })
      unlinkSync(wav)
      return wordsFromWhisper(JSON.parse(readFileSync(join(dir, 'whisper.json'), 'utf8')))
    })
  }

  function peaks(file: string): Job<Peaks> {
    return cached(file, 'peaks.json', async () => {
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(PEAK_SAMPLE_RATE), '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024 })
      return { perSecond: PEAKS_PER_SECOND, values: peaksFromPcm(stdout) }
    })
  }

  return {
    probe,
    async analysis(file: string): Promise<Analysis> {
      return { probe: await probe(file), words: transcribe(file), peaks: peaks(file) }
    },
    cachedWords: (file: string) => readCache<Word[]>(file, 'words.json'),
    cachedProbe: (file: string) => readCache<Probe>(file, 'probe.json'),
    // Writes to a temporary name and hard-links into place, so an existing render is never overwritten.
    async render(input: { file: string; clips: readonly Clip[]; outDir: string; name: string; onProgress: (fraction: number) => void }): Promise<string> {
      const info = await probe(input.file)
      mkdirSync(input.outDir, { recursive: true })
      const partial = join(input.outDir, `.partial-${randomUUID()}.mp4`)
      const script = join(dirFor(input.file), `export-${randomUUID()}.filter`)
      writeFileSync(script, exportFilter(input.clips, info))
      const totalUs = input.clips.reduce((sum, c) => sum + c.endMs - c.startMs, 0) * 1000
      const args = ['-v', 'error', '-y', '-i', input.file, '-/filter_complex', script, '-map', '[v]', ...(info.hasAudio ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k'] : []),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', partial]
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
