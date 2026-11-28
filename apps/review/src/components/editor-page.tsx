import { ArrowLeft, Eye, EyeOff, Film, Pause, Play, Redo2, RotateCcw, Scissors, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@yatb/ui/button'
import { Progress } from '@yatb/ui/progress'
import { commentThreads, type Draft, type ProjectDetail } from '../../shared/domain.ts'
import {
  clipIndexAt, cut, editedDurationMs, isKept, playableSource, removeClip, restore, sourceToEdited, split, tokensOf, trim, wordIndexAt, wordSpan,
  type Analysis, type Clip, type Edge, type EdlRevision,
} from '../../shared/edl.ts'
import { api } from '../api.ts'
import { setVersionInHash } from '../route.ts'
import { usePolled } from '../use-polled.ts'
import { Timeline, type Marker, type Tool } from './timeline.tsx'
import { Transcript, type Selection } from './transcript.tsx'

type History = Readonly<{ past: readonly (readonly Clip[])[]; present: readonly Clip[]; future: readonly (readonly Clip[])[] }>
type ExportState = Readonly<{ phase: 'idle' } | { phase: 'running'; progress: number } | { phase: 'done'; version: number } | { phase: 'failed'; error: string }>
type EditorData = Analysis & Readonly<{ edl: EdlRevision }>

// Seek a little before a clip ends, so the frame after a cut point is never shown.
const LOOKAHEAD_MS = 20

function isTyping(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') !== null
}

export function EditorPage({ slug, version }: { slug: string; version?: number }) {
  const { data, error } = usePolled(useCallback(() => api.project(slug), [slug]), slug)
  const draft = data && (version === undefined ? data.drafts.at(-1) : data.drafts.find((d) => d.version === version))
  if (!data) return <main className="review-home">{error ? <p role="alert" className="review-error">{error}</p> : <p className="review-muted">Loading…</p>}</main>
  if (!draft) return <main className="review-home"><p className="review-muted">No draft v{version} in {slug}.</p></main>
  return <Editor key={draft.id} project={data} draft={draft} />
}

function Editor({ project, draft }: { project: ProjectDetail; draft: Draft }) {
  const slug = project.project.slug
  const video = useRef<HTMLVideoElement>(null)
  const [data, setData] = useState<EditorData>()
  const [loadError, setLoadError] = useState('')
  const [history, setHistory] = useState<History>()
  const [revision, setRevision] = useState(0)
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'failed'>('saved')
  const saving = useRef<Promise<unknown>>(Promise.resolve())
  const [sourceMs, setSourceMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [showCuts, setShowCuts] = useState(true)
  const [exportState, setExportState] = useState<ExportState>({ phase: 'idle' })
  const [tool, setTool] = useState<Tool>('select')
  // Held by value, so undo, redo, or an edit that moves the clip simply drops the selection.
  const [selectedClip, setSelectedClip] = useState<Clip | null>(null)

  const durationMs = data?.probe.durationMs ?? 0
  const clips = history?.present ?? []
  const words = data?.words.status === 'ready' ? data.words.value : undefined
  const tokens = useMemo(() => (words ? tokensOf(words, durationMs) : []), [words, durationMs])
  const kept = useMemo(() => tokens.map((t) => isKept(clips, t)), [tokens, clips])
  const current = wordIndexAt(tokens, sourceMs)
  const editedMs = sourceToEdited(clips, sourceMs)
  const selectedIndex = selectedClip ? clips.findIndex((c) => c.startMs === selectedClip.startMs && c.endMs === selectedClip.endMs) : -1
  const markers = useMemo<Marker[]>(() => commentThreads(project.comments.filter((c) => c.draftId === draft.id))
    .map(({ root }) => ({ id: root.id, anchor: root.anchor, body: root.body, status: root.status })), [project.comments, draft.id])

  // Poll the analysis until whisper and the waveform finish; the first payload also seeds the saved edit.
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      try {
        const next = await api.editor(draft.id)
        if (stopped) return
        setData(next)
        setHistory((h) => h ?? { past: [], present: next.edl.clips, future: [] })
        setRevision((r) => r || next.edl.revision)
        if (next.words.status === 'pending' || next.peaks.status === 'pending') timer = setTimeout(load, 1500)
      } catch (reason) {
        if (!stopped) setLoadError(reason instanceof Error ? reason.message : 'Could not load the editor.')
      }
    }
    void load()
    return () => { stopped = true; clearTimeout(timer) }
  }, [draft.id])

  const save = useCallback((next: readonly Clip[]) => {
    setSaveState('saving')
    saving.current = saving.current.then(() => api.saveEdl(draft.id, next)).then((saved) => {
      setRevision(saved.revision)
      setSaveState('saved')
    }, () => setSaveState('failed'))
  }, [draft.id])

  const historyRef = useRef(history)
  historyRef.current = history

  const commit = useCallback((next: readonly Clip[]) => {
    const h = historyRef.current
    if (!h || JSON.stringify(next) === JSON.stringify(h.present) || next.length === 0) return
    setHistory({ past: [...h.past, h.present], present: next, future: [] })
    save(next)
  }, [save])

  const step = useCallback((direction: 'undo' | 'redo') => {
    const h = historyRef.current
    if (!h) return
    const target = direction === 'undo' ? h.past.at(-1) : h.future[0]
    if (!target) return
    setHistory(direction === 'undo'
      ? { past: h.past.slice(0, -1), present: target, future: [h.present, ...h.future] }
      : { past: [...h.past, h.present], present: target, future: h.future.slice(1) })
    save(target)
  }, [save])

  const clipsRef = useRef(clips)
  clipsRef.current = clips

  const seek = useCallback((ms: number) => {
    const media = video.current
    if (!media) return
    media.currentTime = ms / 1000
    setSourceMs(ms)
  }, [])

  // While playing, jump over cut spans so the preview plays the edit without a render.
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = () => {
      const media = video.current
      if (!media) return
      const at = media.currentTime * 1000
      const list = clipsRef.current
      const inside = clipIndexAt(list, at)
      const target = inside < 0 ? playableSource(list, at) : clipIndexAt(list, at + LOOKAHEAD_MS) === inside ? at : playableSource(list, list[inside]!.endMs)
      if (target === null) {
        media.pause()
        setSourceMs(list.at(-1)?.endMs ?? at)
        return
      }
      // A blade split runs straight into the next clip, so seek only across a real cut.
      const jump = target > at + LOOKAHEAD_MS
      if (jump) media.currentTime = target / 1000
      setSourceMs(jump ? target : at)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const togglePlayback = useCallback(() => {
    const media = video.current
    if (!media) return
    if (!media.paused) return media.pause()
    const list = clipsRef.current
    const from = playableSource(list, media.currentTime * 1000) ?? list[0]?.startMs ?? 0
    media.currentTime = from / 1000
    void media.play().catch(() => setPlaying(false))
  }, [])

  const selectedSpan = selection && tokens.length > 0 ? wordSpan(tokens, selection.anchor, selection.focus) : null
  const selectedKept = selection ? kept.slice(Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus) + 1) : []
  const selectionHasCut = selectedKept.some((k) => !k)
  const selectionHasKept = selectedKept.some(Boolean)

  const cutSelection = useCallback(() => {
    if (!selectedSpan) return
    commit(cut(clips, selectedSpan, durationMs))
    setSelection(null)
  }, [selectedSpan, clips, durationMs, commit])

  const restoreSelection = useCallback(() => {
    if (!selectedSpan) return
    commit(restore(clips, selectedSpan, durationMs))
    setSelection(null)
  }, [selectedSpan, clips, durationMs, commit])

  const selectWords = useCallback((next: Selection | null) => {
    setSelection(next)
    if (next) setSelectedClip(null)
  }, [])

  const selectClip = useCallback((index: number | null) => {
    setSelectedClip(index === null ? null : clipsRef.current[index] ?? null)
    if (index !== null) setSelection(null)
  }, [])

  const chooseTool = useCallback((next: Tool) => {
    setTool(next)
    if (next === 'blade') setSelectedClip(null)
  }, [])

  const splitAt = useCallback((at: number) => commit(split(clipsRef.current, at)), [commit])

  const deleteClip = useCallback(() => {
    if (selectedIndex < 0) return
    commit(removeClip(clipsRef.current, selectedIndex))
    setSelectedClip(null)
  }, [selectedIndex, commit])

  const onTrim = useCallback((index: number, edge: Edge, toMs: number) => commit(trim(clipsRef.current, index, edge, toMs, durationMs)), [commit, durationMs])

  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (isTyping(event.target)) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (mod && key === 'z') { step(event.shiftKey ? 'redo' : 'undo'); event.preventDefault(); return }
      if (mod && key === 'y') { step('redo'); event.preventDefault(); return }
      if (mod || event.altKey) return
      if (key === ' ' && !(event.target instanceof Element && event.target.closest('button, a'))) { togglePlayback(); event.preventDefault() }
      else if ((key === 'backspace' || key === 'delete') && selection) { cutSelection(); event.preventDefault() }
      else if ((key === 'backspace' || key === 'delete') && selectedIndex >= 0) { deleteClip(); event.preventDefault() }
      else if (key === 'r' && selection && selectionHasCut) { restoreSelection(); event.preventDefault() }
      else if (key === 'x') chooseTool('blade')
      else if (key === 'a') chooseTool('select')
      else if (key === 'escape') { setSelection(null); setSelectedClip(null) }
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [step, togglePlayback, cutSelection, restoreSelection, deleteClip, chooseTool, selection, selectionHasCut, selectedIndex])

  async function startExport() {
    setExportState({ phase: 'running', progress: 0 })
    try {
      await saving.current
      let saved = revision
      if (saved === 0) saved = (await api.saveEdl(draft.id, clips)).revision
      const { jobId } = await api.startExport(draft.id, saved)
      for (;;) {
        await new Promise((done) => setTimeout(done, 1000))
        const job = await api.exportJob(jobId)
        if (job.status === 'running') setExportState({ phase: 'running', progress: job.progress })
        else return setExportState(job.status === 'done' ? { phase: 'done', version: job.version } : { phase: 'failed', error: job.error })
      }
    } catch (reason) {
      setExportState({ phase: 'failed', error: reason instanceof Error ? reason.message : 'Export failed.' })
    }
  }

  const latest = project.drafts.at(-1)!
  return <main className="ed-page">
    <header className="ed-header">
      <div className="ed-title">
        <Button variant="ghost" size="sm" asChild><a href={`#/p/${slug}?v=${draft.version}`}><ArrowLeft /> Review</a></Button>
        <h1>{project.project.title}</h1>
        <span className="review-muted">Editing v{draft.version}{latest.version > draft.version ? ` · v${latest.version} is newer` : ''}</span>
      </div>
      <div className="ed-actions">
        <span className="review-muted" role="status">{saveState === 'saving' ? 'Saving…' : saveState === 'failed' ? 'Save failed' : revision > 0 ? `Saved r${revision}` : 'No edits yet'}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Undo" title="Undo (⌘Z)" disabled={!history?.past.length} onClick={() => step('undo')}><Undo2 /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Redo" title="Redo (⇧⌘Z)" disabled={!history?.future.length} onClick={() => step('redo')}><Redo2 /></Button>
        <Button variant="outline" size="sm" onClick={() => setShowCuts((s) => !s)}>{showCuts ? <EyeOff /> : <Eye />} {showCuts ? 'Collapse cuts' : 'Show cuts'}</Button>
        {exportState.phase === 'running'
          ? <div className="ed-export-progress"><Progress value={exportState.progress * 100} aria-label="Export progress" /><span className="review-muted">Rendering {Math.round(exportState.progress * 100)}%</span></div>
          : exportState.phase === 'done'
            ? <Button size="sm" onClick={() => setVersionInHash(slug, exportState.version)}><Film /> Open v{exportState.version}</Button>
            : <Button size="sm" disabled={!history} onClick={() => void startExport()}><Film /> Export as v{latest.version + 1}</Button>}
      </div>
    </header>
    {exportState.phase === 'failed' && <p role="alert" className="review-error ed-banner">{exportState.error}</p>}
    {loadError && <p role="alert" className="review-error ed-banner">{loadError}</p>}
    <div className="ed-main">
      <section className="ed-left" aria-label="Transcript editor">
        <div className="ed-selection-bar" data-active={selection !== null || undefined}>
          {selection
            ? <>
              <Button size="sm" variant="outline" disabled={!selectionHasKept} onClick={cutSelection}><Scissors /> Cut <kbd>⌫</kbd></Button>
              <Button size="sm" variant="outline" disabled={!selectionHasCut} onClick={restoreSelection}><RotateCcw /> Restore <kbd>R</kbd></Button>
              <span className="review-muted">{Math.abs(selection.focus - selection.anchor) + 1} selected · Esc to clear</span>
            </>
            : <span className="review-muted">Drag across words (or double-click one) to select. Delete cuts them. Click a word to jump there.</span>}
        </div>
        {data?.words.status === 'failed' ? <p role="alert" className="review-error ed-pad">Transcription failed: {data.words.error}</p>
          : !words ? <div className="ed-pad ed-transcribing"><span className="ed-spinner" aria-hidden="true" /> <span className="review-muted">Transcribing with whisper… word timings are cached after the first run.</span></div>
          : <Transcript tokens={tokens} kept={kept} current={current} follow={playing} selection={selection} showCuts={showCuts} onSelect={selectWords} onSeek={seek} />}
      </section>
      <section className="ed-right" aria-label="Preview">
        <div className="ed-video">
          <video ref={video} src={`/media/${draft.id}`} preload="auto" playsInline onClick={togglePlayback}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
            onSeeked={(event) => { if (event.currentTarget.paused) setSourceMs(event.currentTarget.currentTime * 1000) }} />
        </div>
        <div className="ed-transport">
          <Button variant="outline" size="icon" aria-label={playing ? 'Pause' : 'Play'} title="Play / pause (Space)" onClick={togglePlayback}>{playing ? <Pause /> : <Play />}</Button>
          <div className="review-muted">Plays the edit live, skipping cuts. {(editedDurationMs(clips) / 1000).toFixed(1)}s of {(durationMs / 1000).toFixed(1)}s kept.</div>
        </div>
      </section>
    </div>
    <Timeline tool={tool} selectedClip={selectedIndex} onTool={chooseTool} onSelectClip={selectClip} onSplit={splitAt} onDeleteClip={deleteClip}
      clips={clips} durationMs={durationMs} peaks={data?.peaks.status === 'ready' ? data.peaks.value : undefined}
      editedMs={editedMs} follow={playing} markers={markers} onSeek={seek} onTrim={onTrim} />
  </main>
}
