import { Maximize2, MousePointer2, Scissors, Trash2, Type, ZoomIn, ZoomOut } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@yatb/ui/button'
import { formatTimestamp } from '../../shared/domain.ts'
import { placedClips, totalMs, withClips, type Edit, type Overlay } from '../../shared/edit.ts'
import { trim, type Edge, type Peaks } from '../../shared/edl.ts'

// Markers are already placed in edited time; `cut` marks a comment whose moment the edit no longer plays.
export type Marker = Readonly<{ id: string; startMs: number; endMs: number | null; body: string; status: string; cut: boolean }>
export type Tool = 'select' | 'blade'
export type ClipRef = Readonly<{ section: number; index: number }>
type Props = Readonly<{
  edit: Edit
  durations: ReadonlyMap<string, number>
  peaks: ReadonlyMap<string, Peaks>
  labels: ReadonlyMap<string, string>
  tool: Tool
  selectedClip: ClipRef | null
  selectedOverlay: string | null
  onTool: (tool: Tool) => void
  onSelectClip: (clip: ClipRef | null) => void
  onSelectOverlay: (id: string | null) => void
  onSplit: (editedMs: number) => void
  onDeleteClip: () => void
  onTrim: (clip: ClipRef, edge: Edge, toMs: number) => void
  onOverlayTime: (id: string, atMs: number, durationMs: number) => void
  editedMs: number
  follow: boolean
  markers: readonly Marker[]
  onSeek: (editedMs: number) => void
}>
type TrimDrag = Readonly<{ clip: ClipRef; edge: Edge; fromMs: number; startX: number; toMs: number }>
type OverlayDrag = Readonly<{ id: string; mode: 'move' | Edge; startX: number; deltaMs: number }>

const PAD = 16
const MIN_PX_PER_S = 2
const MAX_PX_PER_S = 400
const MIN_OVERLAY_MS = 100
const TICK_STEPS_S = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]

function dragged(o: Overlay, drag: OverlayDrag | null): Overlay {
  if (!drag || drag.id !== o.id) return o
  const end = o.atMs + o.durationMs
  if (drag.mode === 'move') return { ...o, atMs: Math.max(0, o.atMs + drag.deltaMs) }
  if (drag.mode === 'start') { const atMs = Math.max(0, Math.min(end - MIN_OVERLAY_MS, o.atMs + drag.deltaMs)); return { ...o, atMs, durationMs: end - atMs } }
  return { ...o, durationMs: Math.max(MIN_OVERLAY_MS, o.durationMs + drag.deltaMs) }
}

// Overlays that overlap in time go on separate rows, so none hides another.
function overlayRows(overlays: readonly Overlay[]): Map<string, number> {
  const ends: number[] = []
  const rows = new Map<string, number>()
  for (const o of [...overlays].sort((a, b) => a.atMs - b.atMs)) {
    let row = ends.findIndex((end) => end <= o.atMs)
    if (row < 0) row = ends.push(0) - 1
    ends[row] = o.atMs + o.durationMs
    rows.set(o.id, row)
  }
  return rows
}

export const Timeline = memo(function Timeline(props: Props) {
  const { edit, durations, peaks, labels, tool, selectedClip, selectedOverlay, onTool, onSelectClip, onSelectOverlay, onSplit, onDeleteClip, onTrim, onOverlayTime, editedMs, follow, markers, onSeek } = props
  const scroller = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [viewport, setViewport] = useState({ left: 0, width: 800 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [drag, setDrag] = useState<TrimDrag | null>(null)
  const [overlayDrag, setOverlayDrag] = useState<OverlayDrag | null>(null)
  const scrubbing = useRef(false)
  const [bladeMs, setBladeMs] = useState<number | null>(null)

  const shown = useMemo(() => {
    if (!drag) return edit
    const section = edit.sections[drag.clip.section]!
    return withClips(edit, drag.clip.section, trim(section.clips, drag.clip.index, drag.edge, drag.toMs, durations.get(section.sourceId) ?? 0))
  }, [edit, drag, durations])
  const placed = useMemo(() => placedClips(shown), [shown])
  const rows = useMemo(() => overlayRows(edit.overlays), [edit.overlays])
  const rowCount = Math.max(1, ...[...rows.values()].map((r) => r + 1))
  const total = totalMs(shown)
  const sourceTotal = shown.sections.reduce((sum, s) => sum + (durations.get(s.sourceId) ?? 0), 0)
  const fit = Math.max(MIN_PX_PER_S, (viewport.width - PAD * 2) / Math.max(1, total / 1000))
  const pxPerS = zoom ?? fit
  const pxPerMs = pxPerS / 1000
  const xOf = (ms: number) => PAD + ms * pxPerMs
  const msAt = (clientX: number) => {
    const box = scroller.current!.getBoundingClientRect()
    return Math.max(0, Math.min(total, (clientX - box.left + scroller.current!.scrollLeft - PAD) / pxPerMs))
  }

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => setViewport({ left: el.scrollLeft, width: el.clientWidth })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    el.addEventListener('scroll', measure, { passive: true })
    return () => { observer.disconnect(); el.removeEventListener('scroll', measure) }
  }, [])

  // React's onWheel is passive, so pinch and ctrl-wheel zoom need a native listener to cancel page zoom.
  const zoomRef = useRef(zoomAround)
  zoomRef.current = zoomAround
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      zoomRef.current(Math.exp(-event.deltaY * 0.01), event.clientX)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  function zoomAround(factor: number, clientX?: number) {
    const el = scroller.current
    if (!el) return
    const box = el.getBoundingClientRect()
    const anchorX = clientX === undefined ? xOf(editedMs) - el.scrollLeft : clientX - box.left
    const anchorMs = (el.scrollLeft + anchorX - PAD) / pxPerMs
    const next = Math.max(MIN_PX_PER_S, Math.min(MAX_PX_PER_S, pxPerS * factor))
    setZoom(next)
    requestAnimationFrame(() => { el.scrollLeft = PAD + anchorMs * (next / 1000) - anchorX })
  }

  useEffect(() => {
    const el = scroller.current
    if (!follow || !el) return
    const x = xOf(editedMs)
    if (x < el.scrollLeft + PAD || x > el.scrollLeft + el.clientWidth - PAD) el.scrollLeft = x - el.clientWidth * 0.15
  })

  useEffect(() => {
    const el = canvas.current
    if (!el) return
    const ratio = window.devicePixelRatio || 1
    const height = el.clientHeight
    el.width = Math.round(viewport.width * ratio)
    el.height = Math.round(height * ratio)
    const ctx = el.getContext('2d')!
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, viewport.width, height)
    ctx.fillStyle = getComputedStyle(el).color
    const mid = height / 2
    const msPerPx = 1 / pxPerMs
    for (const clip of placed) {
      const wave = peaks.get(clip.sourceId)
      if (!wave) continue
      const from = Math.max(xOf(clip.atMs), viewport.left)
      const to = Math.min(xOf(clip.atMs + clip.endMs - clip.startMs), viewport.left + viewport.width)
      for (let x = Math.floor(from); x < to; x++) {
        const sourceMs = clip.startMs + (x - xOf(clip.atMs)) * msPerPx
        const a = Math.floor((sourceMs / 1000) * wave.perSecond)
        const b = Math.max(a + 1, Math.floor(((sourceMs + msPerPx) / 1000) * wave.perSecond))
        let peak = 0
        for (let i = a; i < b && i < wave.values.length; i++) peak = Math.max(peak, wave.values[i]!)
        const h = Math.max(1, (peak / 100) * (height - 8))
        ctx.fillRect(x - viewport.left, mid - h / 2, 1, h)
      }
    }
  }, [placed, peaks, pxPerMs, viewport])

  const ticks = useMemo(() => {
    const step = (TICK_STEPS_S.find((s) => s * pxPerS >= 90) ?? 600) * 1000
    const first = Math.floor(Math.max(0, (viewport.left - PAD) / pxPerMs) / step) * step
    const last = Math.min(total, (viewport.left + viewport.width) / pxPerMs)
    const out: number[] = []
    for (let ms = first; ms <= last; ms += step) out.push(ms)
    return out
  }, [pxPerS, pxPerMs, viewport, total])

  function startTrim(event: React.PointerEvent, clip: ClipRef, edge: Edge) {
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    const c = edit.sections[clip.section]!.clips[clip.index]!
    const fromMs = edge === 'start' ? c.startMs : c.endMs
    setDrag({ clip, edge, fromMs, startX: event.clientX, toMs: fromMs })
  }

  function endTrim() {
    if (drag && Math.abs(drag.toMs - drag.fromMs) >= 1) onTrim(drag.clip, drag.edge, drag.toMs)
    setDrag(null)
  }

  function startOverlayDrag(event: React.PointerEvent, id: string, mode: OverlayDrag['mode']) {
    if (event.button !== 0) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    onSelectOverlay(id)
    setOverlayDrag({ id, mode, startX: event.clientX, deltaMs: 0 })
  }

  function endOverlayDrag() {
    const o = overlayDrag && edit.overlays.find((x) => x.id === overlayDrag.id)
    if (o && Math.abs(overlayDrag.deltaMs) >= 1) { const next = dragged(o, overlayDrag); onOverlayTime(o.id, Math.round(next.atMs), Math.round(next.durationMs)) }
    setOverlayDrag(null)
  }

  // Blade splits where you click. Select picks the clip under the pointer (or clears it on empty track) and scrubs.
  function press(event: React.PointerEvent) {
    if (event.button !== 0) return
    const atMs = msAt(event.clientX)
    if (tool === 'blade') return onSplit(atMs)
    const el = event.target instanceof Element ? event.target.closest<HTMLElement>('.ed-clip') : null
    onSelectClip(el ? { section: Number(el.dataset.section), index: Number(el.dataset.clip) } : null)
    onSelectOverlay(null)
    scrubbing.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    onSeek(atMs)
  }

  const inner = Math.max(viewport.width, xOf(total) + PAD)
  return <section className="ed-timeline" aria-label="Timeline">
    <div className="ed-timeline-bar">
      <output className="ed-time">{formatTimestamp(editedMs)} / {formatTimestamp(total)}</output>
      <span className="review-muted">{placed.length} clip{placed.length === 1 ? '' : 's'} from {shown.sections.length} section{shown.sections.length === 1 ? '' : 's'} · {formatTimestamp(Math.max(0, sourceTotal - total))} cut</span>
      <div className="ed-tools" role="group" aria-label="Timeline tool">
        <Button variant={tool === 'select' ? 'secondary' : 'ghost'} size="sm" aria-pressed={tool === 'select'} title="Select clips (A)" onClick={() => onTool('select')}><MousePointer2 /> Select <kbd>A</kbd></Button>
        <Button variant={tool === 'blade' ? 'secondary' : 'ghost'} size="sm" aria-pressed={tool === 'blade'} title="Blade: click a clip to split it (X)" onClick={() => onTool('blade')}><Scissors /> Blade <kbd>X</kbd></Button>
        {selectedClip && <Button variant="ghost" size="sm" title="Delete the selected clip (⌫)" onClick={onDeleteClip}><Trash2 /> Delete clip <kbd>⌫</kbd></Button>}
      </div>
      <div className="ed-zoom">
        <Button variant="ghost" size="icon-sm" aria-label="Zoom out" title="Zoom out (⌘ scroll)" onClick={() => zoomAround(1 / 1.6)}><ZoomOut /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Zoom in" title="Zoom in (⌘ scroll)" onClick={() => zoomAround(1.6)}><ZoomIn /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Fit timeline" title="Fit" onClick={() => setZoom(null)}><Maximize2 /></Button>
      </div>
    </div>
    <div ref={scroller} className="ed-timeline-scroll">
      <div className="ed-timeline-inner" style={{ width: inner }}
        data-tool={tool}
        onPointerDown={press}
        onPointerMove={(event) => {
          if (drag) setDrag({ ...drag, toMs: drag.fromMs + (event.clientX - drag.startX) / pxPerMs })
          else if (overlayDrag) setOverlayDrag({ ...overlayDrag, deltaMs: (event.clientX - overlayDrag.startX) / pxPerMs })
          else if (tool === 'blade') setBladeMs(msAt(event.clientX))
          else if (scrubbing.current) onSeek(msAt(event.clientX))
        }}
        onPointerLeave={() => setBladeMs(null)}
        onPointerUp={() => { scrubbing.current = false }}>
        <div className="ed-ruler">{ticks.map((ms) => <span key={ms} style={{ left: xOf(ms) }}>{formatTimestamp(ms)}</span>)}</div>
        <div className="ed-markers">{markers.map((m) => {
          const left = xOf(m.startMs)
          const width = m.endMs === null ? undefined : Math.max(3, xOf(m.endMs) - left)
          return <Button key={m.id} type="button" variant="ghost" size="icon-xs" className="ed-marker" data-range={width !== undefined || undefined} data-cut={m.cut || undefined}
            data-status={m.status} style={{ left, width }} title={`${formatTimestamp(m.startMs)} · ${m.body}`} aria-label={`Comment at ${formatTimestamp(m.startMs)}: ${m.body}`}
            onPointerDown={(event) => event.stopPropagation()} onClick={() => onSeek(m.startMs)} />
        })}</div>
        <div className="ed-overlay-lane" aria-label="Overlays" style={{ height: rowCount * 24 }}>{edit.overlays.map((raw) => {
          const o = dragged(raw, overlayDrag)
          const label = o.content.kind === 'text' ? o.content.text : labels.get(o.content.sourceId) ?? 'Media'
          return <div key={o.id} className="ed-overlay-bar" data-kind={o.content.kind} data-selected={selectedOverlay === o.id || undefined}
            style={{ left: xOf(o.atMs), width: Math.max(6, o.durationMs * pxPerMs), top: (rows.get(o.id) ?? 0) * 24 + 1 }} title={`${label} · ${formatTimestamp(o.atMs)}–${formatTimestamp(o.atMs + o.durationMs)}`}
            role="button" aria-label={`Overlay ${label}`}
            onPointerDown={(event) => startOverlayDrag(event, o.id, 'move')} onPointerUp={endOverlayDrag} onPointerCancel={() => setOverlayDrag(null)}>
            {o.content.kind === 'text' && <Type />}<span>{label}</span>
            {(['start', 'end'] as const).map((edge) => <span key={edge} className="ed-handle" data-edge={edge} role="slider" aria-label={`${edge === 'start' ? 'Start' : 'End'} of overlay ${label}`}
              aria-valuenow={edge === 'start' ? o.atMs : o.atMs + o.durationMs}
              onPointerDown={(event) => startOverlayDrag(event, o.id, edge)} />)}
          </div>
        })}</div>
        <div className="ed-track">
          <canvas ref={canvas} className="ed-wave" style={{ left: viewport.left, width: viewport.width }} />
          {placed.map((clip, n) => {
            const ref = { section: clip.section, index: clip.index }
            const first = clip.index === 0
            return <div key={`${clip.section}:${clip.index}`} className="ed-clip" data-index={n} data-section={clip.section} data-clip={clip.index} data-hue={clip.section % 6}
              data-selected={(selectedClip?.section === clip.section && selectedClip.index === clip.index) || undefined}
              data-dragging={(drag?.clip.section === clip.section && drag.clip.index === clip.index) || undefined}
              style={{ left: xOf(clip.atMs), width: Math.max(2, (clip.endMs - clip.startMs) * pxPerMs) }}
              title={`${labels.get(clip.sourceId) ?? ''} ${formatTimestamp(clip.startMs)}–${formatTimestamp(clip.endMs)}`}>
              {first && <span className="ed-clip-label">{labels.get(clip.sourceId)}</span>}
              {(['start', 'end'] as const).map((edge) => <span key={edge} className="ed-handle" data-edge={edge} role="slider"
                aria-label={`${edge === 'start' ? 'Start' : 'End'} of clip ${n + 1}`} aria-valuenow={edge === 'start' ? clip.startMs : clip.endMs}
                onPointerDown={(event) => drag === null && startTrim(event, ref, edge)} onPointerUp={endTrim} onPointerCancel={() => setDrag(null)} />)}
            </div>
          })}
        </div>
        {tool === 'blade' && bladeMs !== null && <div className="ed-blade-line" style={{ left: xOf(bladeMs) }} />}
        <div className="ed-playhead" style={{ left: xOf(editedMs) }} />
      </div>
    </div>
  </section>
})
