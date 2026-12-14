import { ArrowLeft, Captions, Eye, EyeOff, Film, Pause, Pencil, Play, Redo2, RotateCcw, Scissors, Trash2, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@yatb/ui/button'
import { Progress } from '@yatb/ui/progress'
import { Input } from '@yatb/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@yatb/ui/select'
import { Slider } from '@yatb/ui/slider'
import { Textarea } from '@yatb/ui/textarea'
import { formatTimestamp } from '../../shared/domain.ts'
import {
  ASPECTS, MAX_VIDEO_SCALE, captionCues, correct, editedAt, insertSection, locate, moveSection, positionAt, removeOverlay, resizeVideo, totalMs, upsertOverlay,
  videoBox, withClips, wordText, type Aspect, type Box, type Edit, type Overlay, type Pos,
} from '../../shared/edit.ts'
import { clipIndexAt, cut, editedDurationMs, fullClip, isKept, removeClip, restore, split, tokensOf, trim, wordIndexAt, wordSpan, type Edge, type Peaks, type Word } from '../../shared/edl.ts'
import { api, type EditorPayload, type SourceInfo } from '../api.ts'
import { setVersionInHash } from '../route.ts'
import { captionImage } from '../text-image.ts'
import { AddMenu } from './add-menu.tsx'
import { CAPTIONS_ID, Preview, VIDEO_ID, outputFrame, overlayImage, type PreviewHandle } from './preview.tsx'
import { Timeline, type ClipRef, type Marker, type Tool } from './timeline.tsx'
import { Transcript, type Selection, type TranscriptSection } from './transcript.tsx'

type History = Readonly<{ past: readonly Edit[]; present: Edit; future: readonly Edit[] }>
type ExportState = Readonly<{ phase: 'idle' } | { phase: 'running'; progress: number } | { phase: 'done'; version: number } | { phase: 'failed'; error: string }>
// Held by value, so undo, redo, or an edit that moves the clip simply drops the selection.
type SelectedClip = Readonly<{ section: number; startMs: number; endMs: number }>

const TEXT_MS = 3000
const MEDIA_MS = 5000

function isTyping(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]') !== null
}

function pending(source: SourceInfo | undefined): boolean {
  return source?.words?.status === 'pending' || source?.peaks?.status === 'pending'
}

export function EditorPage({ slug, version }: { slug: string; version?: number }) {
  const preview = useRef<PreviewHandle>(null)
  const [data, setData] = useState<EditorPayload>()
  const [loadError, setLoadError] = useState('')
  const [reload, setReload] = useState(0)
  const [history, setHistory] = useState<History>()
  const [revision, setRevision] = useState(0)
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'failed'>('saved')
  const saving = useRef<Promise<unknown>>(Promise.resolve())
  // The edit last confirmed by the server, so export renders exactly what is on screen.
  const lastSaved = useRef<{ json: string; revision: number } | null>(null)
  // The newest revision this tab knows about, and how many of its own saves are still in flight.
  const knownRevision = useRef(0)
  const unsaved = useRef(0)
  const [pos, setPos] = useState<Pos>({ section: 0, sourceMs: 0 })
  const [playing, setPlaying] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [selectedClip, setSelectedClip] = useState<SelectedClip | null>(null)
  const [selectedOverlay, setSelectedOverlay] = useState<string | null>(null)
  const [showCuts, setShowCuts] = useState(true)
  const [exportState, setExportState] = useState<ExportState>({ phase: 'idle' })
  const [tool, setTool] = useState<Tool>('select')
  const [latestVersion, setLatestVersion] = useState<number>()
  const [title, setTitle] = useState(slug)

  const edit = history?.present
  const dataRef = useRef(data)
  dataRef.current = data
  const sources = useMemo(() => new Map((data?.sources ?? []).map((s) => [s.id, s])), [data])
  const durations = useMemo(() => new Map([...sources].map(([id, s]) => [id, s.probe.durationMs])), [sources])
  const labels = useMemo(() => new Map([...sources].map(([id, s]) => [id, s.label])), [sources])
  const peaks = useMemo(() => new Map([...sources].flatMap(([id, s]) => (s.peaks?.status === 'ready' ? [[id, s.peaks.value] as [string, Peaks]] : []))), [sources])
  const wordsBySource = useMemo(() => new Map([...sources].flatMap(([id, s]) => (s.words?.status === 'ready' ? [[id, s.words.value] as [string, Word[]]] : []))), [sources])
  const cues = useMemo(() => (edit ? captionCues(edit, wordsBySource) : []), [edit, wordsBySource])
  const [correcting, setCorrecting] = useState<string | null>(null)
  const tokensBySource = useMemo(() => new Map([...wordsBySource].map(([id, w]) => [id, tokensOf(w, durations.get(id)!)])), [wordsBySource, durations])

  // Poll while whisper or the waveform still runs for any recording; the first payload seeds the edit.
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      try {
        const [next, project] = await Promise.all([api.editor(slug, version), api.project(slug)])
        if (stopped) return
        setData(next)
        setLatestVersion(project.drafts.at(-1)?.version ?? 0)
        setTitle(project.project.title)
        setHistory((h) => h ?? { past: [], present: next.base.edit, future: [] })
        setRevision((r) => r || next.base.revision)
        knownRevision.current = Math.max(knownRevision.current, next.latestRevision)
        if (next.base.revision > 0) lastSaved.current ??= { json: JSON.stringify(next.base.edit), revision: next.base.revision }
        if (next.sources.some(pending)) timer = setTimeout(load, 1500)
      } catch (reason) {
        if (!stopped) setLoadError(reason instanceof Error ? reason.message : 'Could not load the editor.')
      }
    }
    void load()
    return () => { stopped = true; clearTimeout(timer) }
  }, [slug, version, reload])

  // Word selections are indices into one section, so they mean nothing once the section list changes.
  const dropStaleSelection = (from: Edit, to: Edit) => {
    if (from.sections.map((s) => s.sourceId).join() !== to.sections.map((s) => s.sourceId).join()) setSelection(null)
  }

  const save = useCallback((next: Edit) => {
    setSaveState('saving')
    unsaved.current++
    saving.current = saving.current.then(() => api.saveEdit(slug, next)).then((saved) => {
      knownRevision.current = Math.max(knownRevision.current, saved.revision)
      lastSaved.current = { json: JSON.stringify(next), revision: saved.revision }
      setRevision(saved.revision)
      setSaveState('saved')
    }, () => setSaveState('failed')).finally(() => { unsaved.current-- })
  }, [slug])

  const historyRef = useRef(history)
  historyRef.current = history

  // Edits saved outside this tab (Claude through the review CLI, another window) arrive as one undoable step. Revisions from
  // before the editor opened are not applied, so opening an older version is not pulled forward.
  useEffect(() => {
    const timer = setInterval(async () => {
      if (unsaved.current > 0 || !historyRef.current) return
      const latest = await api.latestEdit(slug).catch(() => null)
      const h = historyRef.current
      if (!latest || !h || unsaved.current > 0 || latest.revision <= knownRevision.current) return
      knownRevision.current = latest.revision
      lastSaved.current = { json: JSON.stringify(latest.edit), revision: latest.revision }
      setRevision(latest.revision)
      if (JSON.stringify(latest.edit) === JSON.stringify(h.present)) return
      const updated = { past: [...h.past, h.present], present: latest.edit, future: [] }
      historyRef.current = updated
      setHistory(updated)
      dropStaleSelection(h.present, latest.edit)
      // A section or overlay from a recording this tab has not loaded needs the editor payload again.
      const loaded = new Set(dataRef.current?.sources.map((s) => s.id))
      if ([...latest.edit.sections.map((s) => s.sourceId), ...latest.edit.overlays.flatMap((o) => (o.content.kind === 'media' ? [o.content.sourceId] : []))].some((id) => !loaded.has(id))) setReload((r) => r + 1)
    }, 2000)
    return () => clearInterval(timer)
  }, [slug])

  const apply = useCallback((from: Edit, updated: History) => {
    historyRef.current = updated
    setHistory(updated)
    dropStaleSelection(from, updated.present)
    save(updated.present)
  }, [save])

  const commit = useCallback((next: Edit) => {
    const h = historyRef.current
    if (!h || JSON.stringify(next) === JSON.stringify(h.present) || next.sections.length === 0) return
    apply(h.present, { past: [...h.past, h.present], present: next, future: [] })
  }, [apply])

  const step = useCallback((direction: 'undo' | 'redo') => {
    const h = historyRef.current
    if (!h) return
    const target = direction === 'undo' ? h.past.at(-1) : h.future[0]
    if (!target) return
    apply(h.present, direction === 'undo'
      ? { past: h.past.slice(0, -1), present: target, future: [h.present, ...h.future] }
      : { past: [...h.past, h.present], present: target, future: h.future.slice(1) })
  }, [apply])

  const editRef = useRef(edit)
  const posSource = useRef<string>(undefined)
  const pendingSeek = useRef<Pos | null>(null)
  // When an edit removes or reorders the section under the playhead, follow the same recording moment to wherever it now plays.
  useEffect(() => {
    const previous = editRef.current
    editRef.current = edit
    if (!edit || !previous || edit === previous) return
    if (pendingSeek.current) {
      preview.current?.seek(pendingSeek.current)
      document.querySelectorAll('.ed-section')[pendingSeek.current.section]?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      pendingSeek.current = null
      return
    }
    if (edit.sections[pos.section]?.sourceId === posSource.current) return
    const at = posSource.current ? locate(edit, posSource.current, pos.sourceMs) : null
    preview.current?.seek(positionAt(edit, Math.min(at ?? editedAt(previous, pos), totalMs(edit))))
  }, [edit])

  const onPos = useCallback((next: Pos) => {
    posSource.current = editRef.current?.sections[next.section]?.sourceId
    setPos(next)
  }, [])
  const seekSource = useCallback((section: number, sourceMs: number) => preview.current?.seek({ section, sourceMs }), [])
  const seekEdited = useCallback((ms: number) => { if (editRef.current) preview.current?.seek(positionAt(editRef.current, ms)) }, [])
  const togglePlayback = useCallback(() => preview.current?.toggle(), [])

  const transcriptSections = useMemo<TranscriptSection[]>(() => (edit?.sections ?? []).map((section) => {
    const source = sources.get(section.sourceId)
    const tokens = tokensBySource.get(section.sourceId) ?? null
    return {
      label: source?.label ?? 'Missing source', keptMs: editedDurationMs(section.clips), durationMs: source?.probe.durationMs ?? 0, tokens,
      status: !source?.words ? 'silent' : source.words.status, kept: tokens ? tokens.map((t) => isKept(section.clips, t)) : [],
      texts: tokens ? tokens.map((t) => (t.gap || !edit ? t.text : wordText(edit, section.sourceId, t.word, t.text))) : [],
      edited: tokens ? tokens.map((t) => !t.gap && edit?.corrections[section.sourceId]?.[String(t.word)] !== undefined) : [],
    }
  }), [edit, sources, tokensBySource])

  const currentTokens = transcriptSections[pos.section]?.tokens
  const current = useMemo(() => ({ section: pos.section, index: currentTokens ? wordIndexAt(currentTokens, pos.sourceMs) : -1 }), [pos.section, pos.sourceMs, currentTokens])
  const editedMs = edit ? editedAt(edit, pos) : 0

  const markers = useMemo<Marker[]>(() => !edit ? [] : (data?.markers ?? []).flatMap((m) => {
    const startMs = locate(edit, m.sourceId, m.sourceMs)
    if (startMs === null) return []
    const endMs = m.endSourceMs === null ? null : locate(edit, m.sourceId, m.endSourceMs)
    const cut = !edit.sections.some((s) => s.sourceId === m.sourceId && clipIndexAt(s.clips, m.sourceMs) >= 0)
    return [{ id: m.id, startMs, endMs: endMs !== null && endMs > startMs ? endMs : null, body: m.body, status: m.status, cut }]
  }), [edit, data?.markers])

  const selectedSection = selection && edit?.sections[selection.section]
  const selectedTokens = selection ? transcriptSections[selection.section]?.tokens : null
  const selectedSpan = selection && selectedTokens?.length ? wordSpan(selectedTokens, selection.anchor, selection.focus) : null
  const [lo, hi] = selection ? [Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus)] : [0, -1]
  const selectedKept = selection ? (transcriptSections[selection.section]?.kept ?? []).slice(lo, hi + 1) : []
  const selectionHasCut = selectedKept.some((k) => !k)
  const selectionHasKept = selectedKept.some(Boolean)
  const clipRef = selectedClip && edit ? (() => {
    const index = edit.sections[selectedClip.section]?.clips.findIndex((c) => c.startMs === selectedClip.startMs && c.endMs === selectedClip.endMs) ?? -1
    return index >= 0 ? { section: selectedClip.section, index } : null
  })() : null
  const overlay = edit?.overlays.find((o) => o.id === selectedOverlay)
  const firstProbe = sources.get(edit?.sections[0]?.sourceId ?? '')?.probe

  const editSection = useCallback((section: number, change: (clips: Edit['sections'][number]['clips'], durationMs: number) => Edit['sections'][number]['clips']) => {
    const e = editRef.current
    const s = e?.sections[section]
    if (!e || !s) return
    commit(withClips(e, section, change(s.clips, durations.get(s.sourceId) ?? 0)))
  }, [commit, durations])

  const cutSelection = useCallback(() => {
    if (!selection || !selectedSpan) return
    editSection(selection.section, (clips, d) => cut(clips, selectedSpan, d))
    setSelection(null)
  }, [selection, selectedSpan, editSection])

  const restoreSelection = useCallback(() => {
    if (!selection || !selectedSpan) return
    editSection(selection.section, (clips, d) => restore(clips, selectedSpan, d))
    setSelection(null)
  }, [selection, selectedSpan, editSection])

  const selectWords = useCallback((next: Selection | null) => {
    setSelection(next)
    setCorrecting(null)
    if (next) { setSelectedClip(null); setSelectedOverlay(null) }
  }, [])

  const selectClip = useCallback((ref: ClipRef | null) => {
    const clip = ref && editRef.current?.sections[ref.section]?.clips[ref.index]
    setSelectedClip(ref && clip ? { section: ref.section, startMs: clip.startMs, endMs: clip.endMs } : null)
    if (ref) { setSelection(null); setSelectedOverlay(null) }
  }, [])

  const selectOverlay = useCallback((id: string | null) => {
    setSelectedOverlay(id)
    if (id) { setSelection(null); setSelectedClip(null) }
  }, [])

  const chooseTool = useCallback((next: Tool) => {
    setTool(next)
    if (next === 'blade') setSelectedClip(null)
  }, [])

  const splitAt = useCallback((ms: number) => {
    const e = editRef.current
    if (!e) return
    const at = positionAt(e, ms)
    editSection(at.section, (clips) => split(clips, at.sourceMs))
  }, [editSection])

  const deleteClip = useCallback(() => {
    if (!clipRef) return
    editSection(clipRef.section, (clips) => removeClip(clips, clipRef.index))
    setSelectedClip(null)
  }, [clipRef, editSection])

  const onTrim = useCallback((ref: ClipRef, edge: Edge, toMs: number) => editSection(ref.section, (clips, d) => trim(clips, ref.index, edge, toMs, d)), [editSection])

  const setOverlay = useCallback((id: string, change: (o: Overlay) => Overlay) => {
    const e = editRef.current
    const o = e?.overlays.find((x) => x.id === id)
    if (e && o) commit(upsertOverlay(e, change(o)))
  }, [commit])
  const onOverlayTime = useCallback((id: string, atMs: number, durationMs: number) => setOverlay(id, (o) => ({ ...o, atMs, durationMs })), [setOverlay])
  const onOverlayBox = useCallback((id: string, box: Box) => {
    const e = editRef.current
    if (id === CAPTIONS_ID) { if (e) commit({ ...e, captions: { ...e.captions, box } }) } else if (id === VIDEO_ID) { if (e) commit({ ...e, frame: { ...e.frame, video: box } }) } else setOverlay(id, (o) => ({ ...o, box }))
  }, [commit, setOverlay])

  const setCaptions = useCallback((on: boolean) => {
    const e = editRef.current
    if (e) commit({ ...e, captions: { ...e.captions, on } })
    if (!on) setSelectedOverlay((id) => (id === CAPTIONS_ID ? null : id))
  }, [commit])

  const deleteOverlay = useCallback(() => {
    const e = editRef.current
    if (!e || !selectedOverlay || selectedOverlay === VIDEO_ID) return
    if (selectedOverlay === CAPTIONS_ID) return setCaptions(false)
    commit(removeOverlay(e, selectedOverlay))
    setSelectedOverlay(null)
  }, [commit, selectedOverlay, setCaptions])

  // The spoken words in the selection: correcting them changes the script text and the captions, never the timing.
  const selectedWords = selectedTokens ? selectedTokens.slice(lo, hi + 1).filter((t) => !t.gap) : []
  const startCorrecting = useCallback(() => {
    if (!selection || !edit || selectedWords.length === 0) return
    const sourceId = edit.sections[selection.section]!.sourceId
    setCorrecting(selectedWords.map((t) => wordText(edit, sourceId, t.word, t.text)).filter(Boolean).join(' '))
  }, [selection, edit, selectedWords])
  function applyCorrection(text: string) {
    if (!selection || !edit) return
    commit(correct(edit, edit.sections[selection.section]!.sourceId, selectedWords.map((t) => t.word), text))
    setCorrecting(null)
    setSelection(null)
  }

  function addToScript(source: SourceInfo) {
    if (!edit) return
    const at = Math.min(pos.section + 1, edit.sections.length)
    // The playhead moves to the new section once its video exists.
    pendingSeek.current = { section: at, sourceMs: 0 }
    commit(insertSection(edit, at, { sourceId: source.id, clips: fullClip(source.probe.durationMs) }))
  }

  function addOverlay(content: Overlay['content'], durationMs: number, box: Box) {
    if (!edit) return
    const id = crypto.randomUUID()
    commit(upsertOverlay(edit, { id, atMs: Math.round(editedMs), durationMs, box, content }))
    selectOverlay(id)
  }

  async function importSource(file: string, label: string) {
    await api.addSource(slug, file, label || undefined)
    setReload((n) => n + 1)
  }

  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (isTyping(event.target)) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (mod && key === 'z') { step(event.shiftKey ? 'redo' : 'undo'); event.preventDefault(); return }
      if (mod && key === 'y') { step('redo'); event.preventDefault(); return }
      if (mod || event.altKey) return
      const remove = key === 'backspace' || key === 'delete'
      if (key === ' ' && !(event.target instanceof Element && event.target.closest('button, a'))) { togglePlayback(); event.preventDefault() }
      else if (remove && selection) { cutSelection(); event.preventDefault() }
      else if (remove && clipRef) { deleteClip(); event.preventDefault() }
      else if (remove && selectedOverlay) { deleteOverlay(); event.preventDefault() }
      else if (key === 'r' && selection && selectionHasCut) { restoreSelection(); event.preventDefault() }
      else if (key === 'enter' && selection) { startCorrecting(); event.preventDefault() }
      else if (key === 'x') chooseTool('blade')
      else if (key === 'a') chooseTool('select')
      else if (key === 'escape') { setSelection(null); setSelectedClip(null); setSelectedOverlay(null) }
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [step, togglePlayback, cutSelection, restoreSelection, startCorrecting, deleteClip, deleteOverlay, chooseTool, selection, selectionHasCut, clipRef, selectedOverlay])

  async function startExport() {
    if (!edit) return
    setExportState({ phase: 'running', progress: 0 })
    try {
      await saving.current
      const json = JSON.stringify(edit)
      const saved = lastSaved.current?.json === json ? lastSaved.current.revision : (await api.saveEdit(slug, edit)).revision
      lastSaved.current = { json, revision: saved }
      setRevision(saved)
      setSaveState('saved')
      const width = outputFrame(edit, sources).width
      const text = Object.fromEntries(edit.overlays.flatMap((o) => { const url = overlayImage(o, width); return url ? [[o.id, url]] : [] }))
      const captionWidth = edit.captions.box.w * width
      const { jobId } = await api.startExport(slug, saved, text, { cues: edit.captions.on ? cues.map((c) => captionImage(c.text, captionWidth)) : [], blank: captionImage('', captionWidth) })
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

  return <main className="ed-page">
    <header className="ed-header">
      <div className="ed-title">
        <Button variant="ghost" size="sm" asChild><a href={`#/p/${slug}${version ? `?v=${version}` : ''}`}><ArrowLeft /> Review</a></Button>
        <h1>{title}</h1>
        <span className="review-muted">Script edit{version ? ` · opened from v${version}` : ''}</span>
      </div>
      <div className="ed-actions">
        <span className="review-muted" role="status">{saveState === 'saving' ? 'Saving…' : saveState === 'failed' ? 'Save failed' : revision > 0 ? `Saved r${revision}` : 'No edits yet'}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Undo" title="Undo (⌘Z)" disabled={!history?.past.length} onClick={() => step('undo')}><Undo2 /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Redo" title="Redo (⇧⌘Z)" disabled={!history?.future.length} onClick={() => step('redo')}><Redo2 /></Button>
        <AddMenu sources={data?.sources ?? []} onScript={addToScript}
          onOverlay={(source) => {
            const aspect = source.probe.width / source.probe.height
            const frame = edit ? outputFrame(edit, sources) : { width: 1080, height: 1920 }
            const w = Math.min(0.6, 0.6 * (frame.height / frame.width) * aspect)
            addOverlay({ kind: 'media', sourceId: source.id, offsetMs: 0 }, source.kind === 'video' ? Math.min(MEDIA_MS, source.probe.durationMs) : MEDIA_MS, { x: (1 - w) / 2, y: 0.08, w })
          }}
          onText={() => addOverlay({ kind: 'text', text: 'Your text here' }, TEXT_MS, { x: 0.1, y: 0.3, w: 0.8 })}
          onImport={importSource} />
        <Select value={edit?.frame.aspect ?? 'auto'} disabled={!edit} onValueChange={(aspect) => edit && commit({ ...edit, frame: { aspect: aspect as Aspect, video: null } })}>
          <SelectTrigger aria-label="Frame" size="sm"><SelectValue /></SelectTrigger>
          <SelectContent>{ASPECTS.map((a) => <SelectItem key={a} value={a}>{ASPECT_LABELS[a]}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant={edit?.captions.on ? 'secondary' : 'outline'} size="sm" aria-pressed={edit?.captions.on ?? false} disabled={!edit} onClick={() => edit && setCaptions(!edit.captions.on)}><Captions /> Captions</Button>
        <Button variant="outline" size="sm" onClick={() => setShowCuts((s) => !s)}>{showCuts ? <EyeOff /> : <Eye />} {showCuts ? 'Collapse cuts' : 'Show cuts'}</Button>
        {exportState.phase === 'running'
          ? <div className="ed-export-progress"><Progress value={exportState.progress * 100} aria-label="Export progress" /><span className="review-muted">Rendering {Math.round(exportState.progress * 100)}%</span></div>
          : exportState.phase === 'done'
            ? <Button size="sm" onClick={() => setVersionInHash(slug, exportState.version)}><Film /> Open v{exportState.version}</Button>
            : <Button size="sm" disabled={!history || latestVersion === undefined} onClick={() => void startExport()}><Film /> Export as v{(latestVersion ?? 0) + 1}</Button>}
      </div>
    </header>
    {exportState.phase === 'failed' && <p role="alert" className="review-error ed-banner">{exportState.error}</p>}
    {loadError && <p role="alert" className="review-error ed-banner">{loadError}</p>}
    {data?.missing.map((m) => <p key={m.id} role="alert" className="review-error ed-banner">Can't read {m.label} ({m.filePath}). Its sections and overlays are left out until the file is back.</p>)}
    <div className="ed-main">
      <section className="ed-left" aria-label="Transcript editor">
        <div className="ed-selection-bar" data-active={selection !== null || undefined}>
          {selection && correcting !== null
            ? <div className="ed-correct">
              <Input aria-label="Corrected text" autoFocus value={correcting} onChange={(event) => setCorrecting(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') { applyCorrection(correcting); event.preventDefault() }
                  if (event.key === 'Escape') { setCorrecting(null); event.preventDefault() }
                }} />
              <Button size="sm" onClick={() => applyCorrection(correcting)}>Apply</Button>
              <span className="review-muted">Changes the words and captions, not the timing</span>
            </div>
            : selection
            ? <>
              <Button size="sm" variant="outline" disabled={!selectionHasKept} onClick={cutSelection}><Scissors /> Cut <kbd>⌫</kbd></Button>
              <Button size="sm" variant="outline" disabled={!selectionHasCut} onClick={restoreSelection}><RotateCcw /> Restore <kbd>R</kbd></Button>
              <Button size="sm" variant="outline" disabled={selectedWords.length === 0} onClick={startCorrecting}><Pencil /> Edit text <kbd>⏎</kbd></Button>
              <span className="review-muted">{Math.abs(selection.focus - selection.anchor) + 1} selected in {selectedSection ? labels.get(selectedSection.sourceId) : ''} · Esc to clear</span>
            </>
            : <span className="review-muted">The full script of every recording, and the source of the captions. Select words to cut (⌫), restore (R), or fix their text (⏎). Click a word to jump there.</span>}
        </div>
        {edit && <Transcript sections={transcriptSections} current={current} follow={playing} selection={selection} showCuts={showCuts}
          onSelect={selectWords} onSeek={seekSource} onMoveSection={(from, to) => edit && commit(moveSection(edit, from, to))}
          onRemoveSection={(s) => edit && commit(withClips(edit, s, []))} />}
      </section>
      <section className="ed-right" aria-label="Preview">
        {edit && <Preview ref={preview} edit={edit} sources={sources} pos={pos} cues={cues} playing={playing} selectedOverlay={selectedOverlay}
          onPos={onPos} onPlaying={setPlaying} onSelectOverlay={selectOverlay} onOverlayBox={onOverlayBox} />}
        {selectedOverlay === CAPTIONS_ID && <div className="ed-inspector" aria-label="Captions">
          <span>Captions</span>
          <span className="review-muted">Generated from the script. Fix a word by selecting it and pressing ⏎. Drag on the video to move, corner to resize.</span>
          <Button variant="ghost" size="sm" onClick={() => setCaptions(false)}><Trash2 /> Hide captions</Button>
        </div>}
        {selectedOverlay === VIDEO_ID && edit && firstProbe && <VideoInspector key={JSON.stringify(edit.frame)} edit={edit} probe={firstProbe} canvas={outputFrame(edit, sources)}
          onBox={(box) => commit({ ...edit, frame: { ...edit.frame, video: box } })} onFill={() => commit({ ...edit, frame: { ...edit.frame, video: null } })} />}
        {overlay && <div className="ed-inspector" aria-label="Overlay">
          {overlay.content.kind === 'text'
            ? <Textarea aria-label="Overlay text" key={`${overlay.id}:${overlay.content.text}`} defaultValue={overlay.content.text} rows={2}
              onBlur={(event) => { const text = event.currentTarget.value.trim(); if (text) setOverlay(overlay.id, (o) => ({ ...o, content: { kind: 'text', text } })) }} />
            : <span>{labels.get(overlay.content.sourceId)}</span>}
          <span className="review-muted">{formatTimestamp(overlay.atMs)}–{formatTimestamp(overlay.atMs + overlay.durationMs)} · drag on the video to move, corner to resize</span>
          <Button variant="ghost" size="sm" onClick={deleteOverlay}><Trash2 /> Delete overlay</Button>
        </div>}
        <div className="ed-transport">
          <Button variant="outline" size="icon" aria-label={playing ? 'Pause' : 'Play'} title="Play / pause (Space)" onClick={togglePlayback}>{playing ? <Pause /> : <Play />}</Button>
          <div className="review-muted">Plays the edit live from the original recordings. {edit ? `${(totalMs(edit) / 1000).toFixed(1)}s across ${edit.sections.length} section${edit.sections.length === 1 ? '' : 's'}.` : ''}</div>
        </div>
      </section>
    </div>
    {edit && <Timeline edit={edit} durations={durations} peaks={peaks} labels={labels} tool={tool} selectedClip={clipRef} selectedOverlay={selectedOverlay}
      onTool={chooseTool} onSelectClip={selectClip} onSelectOverlay={selectOverlay} onSplit={splitAt} onDeleteClip={deleteClip} onTrim={onTrim} onOverlayTime={onOverlayTime}
      editedMs={editedMs} follow={playing} markers={markers} onSeek={seekEdited} />}
  </main>
}

const ASPECT_LABELS: Record<Aspect, string> = { auto: 'Frame: recording', '9:16': 'Frame: 9:16 vertical', '16:9': 'Frame: 16:9 wide', '1:1': 'Frame: 1:1 square' }

// The recordings' size on the frame, kept about its center; the slider saves one revision when released.
function VideoInspector({ edit, probe, canvas, onBox, onFill }: Readonly<{
  edit: Edit; probe: SourceInfo['probe']; canvas: { width: number; height: number }; onBox: (box: Box) => void; onFill: () => void
}>) {
  const box = videoBox(edit.frame, canvas, probe)
  return <div className="ed-inspector" aria-label="Video">
    <span>Video</span>
    <Slider className="ed-video-size" min={0.1} max={MAX_VIDEO_SCALE} step={0.01} defaultValue={[box.w]} aria-label="Video size"
      onValueCommit={([w]) => w !== undefined && onBox(resizeVideo(box, w, canvas, probe))} />
    <span className="review-muted">Drag on the video to move it.</span>
    <Button variant="ghost" size="sm" disabled={edit.frame.video === null} onClick={onFill}>Fill frame</Button>
  </div>
}
