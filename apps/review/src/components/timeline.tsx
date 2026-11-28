import { Maximize2, MousePointer2, Scissors, Trash2, ZoomIn, ZoomOut } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@yatb/ui/button'
import { formatTimestamp, type ReviewAnchor } from '../../shared/domain.ts'
import { clipIndexAt, editedDurationMs, editedToSource, layout, sourceToEdited, trim, type Clip, type Edge, type Peaks } from '../../shared/edl.ts'

export type Marker = Readonly<{ id: string; anchor: ReviewAnchor; body: string; status: string }>
export type Tool = 'select' | 'blade'
type Props = Readonly<{
  tool: Tool
  selectedClip: number
  onTool: (tool: Tool) => void
  onSelectClip: (index: number | null) => void
  onSplit: (sourceMs: number) => void
  onDeleteClip: () => void
  clips: readonly Clip[]
  durationMs: number
  peaks: Peaks | undefined
  editedMs: number
  follow: boolean
  markers: readonly Marker[]
  onSeek: (sourceMs: number) => void
  onTrim: (index: number, edge: Edge, toMs: number) => void
}>
type Drag = Readonly<{ index: number; edge: Edge; fromMs: number; startX: number; toMs: number }>

const PAD = 16
const MIN_PX_PER_S = 2
const MAX_PX_PER_S = 400
const TICK_STEPS_S = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]

export const Timeline = memo(function Timeline({ tool, selectedClip, onTool, onSelectClip, onSplit, onDeleteClip, clips, durationMs, peaks, editedMs, follow, markers, onSeek, onTrim }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [viewport, setViewport] = useState({ left: 0, width: 800 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const scrubbing = useRef(false)
  const [bladeMs, setBladeMs] = useState<number | null>(null)

  const shown = useMemo(() => (drag ? trim(clips, drag.index, drag.edge, drag.toMs, durationMs) : clips), [clips, drag, durationMs])
  const placed = useMemo(() => layout(shown), [shown])
  const totalMs = editedDurationMs(shown)
  const fit = Math.max(MIN_PX_PER_S, (viewport.width - PAD * 2) / Math.max(1, totalMs / 1000))
  const pxPerS = zoom ?? fit
  const pxPerMs = pxPerS / 1000
  const xOf = (ms: number) => PAD + ms * pxPerMs
  const msAt = (clientX: number) => {
    const box = scroller.current!.getBoundingClientRect()
    return Math.max(0, Math.min(totalMs, (clientX - box.left + scroller.current!.scrollLeft - PAD) / pxPerMs))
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
    if (!peaks) return
    ctx.fillStyle = getComputedStyle(el).color
    const mid = height / 2
    const msPerPx = 1 / pxPerMs
    for (const clip of placed) {
      const from = Math.max(xOf(clip.atMs), viewport.left)
      const to = Math.min(xOf(clip.atMs + clip.endMs - clip.startMs), viewport.left + viewport.width)
      for (let x = Math.floor(from); x < to; x++) {
        const sourceMs = clip.startMs + (x - xOf(clip.atMs)) * msPerPx
        const a = Math.floor((sourceMs / 1000) * peaks.perSecond)
        const b = Math.max(a + 1, Math.floor(((sourceMs + msPerPx) / 1000) * peaks.perSecond))
        let peak = 0
        for (let i = a; i < b && i < peaks.values.length; i++) peak = Math.max(peak, peaks.values[i]!)
        const h = Math.max(1, (peak / 100) * (height - 8))
        ctx.fillRect(x - viewport.left, mid - h / 2, 1, h)
      }
    }
  }, [placed, peaks, pxPerMs, viewport])

  const ticks = useMemo(() => {
    const step = (TICK_STEPS_S.find((s) => s * pxPerS >= 90) ?? 600) * 1000
    const first = Math.floor(Math.max(0, (viewport.left - PAD) / pxPerMs) / step) * step
    const last = Math.min(totalMs, (viewport.left + viewport.width) / pxPerMs)
    const out: number[] = []
    for (let ms = first; ms <= last; ms += step) out.push(ms)
    return out
  }, [pxPerS, pxPerMs, viewport, totalMs])

  function startTrim(event: React.PointerEvent, index: number, edge: Edge) {
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    const fromMs = edge === 'start' ? clips[index]!.startMs : clips[index]!.endMs
    setDrag({ index, edge, fromMs, startX: event.clientX, toMs: fromMs })
  }

  function moveTrim(event: React.PointerEvent) {
    if (drag) setDrag({ ...drag, toMs: drag.fromMs + (event.clientX - drag.startX) / pxPerMs })
  }

  function endTrim() {
    if (drag && Math.abs(drag.toMs - drag.fromMs) >= 1) onTrim(drag.index, drag.edge, drag.toMs)
    setDrag(null)
  }

  // Blade splits where you click. Select picks the clip under the pointer (or clears it on empty track) and scrubs.
  function press(event: React.PointerEvent) {
    if (event.button !== 0) return
    const atMs = msAt(event.clientX)
    if (tool === 'blade') return onSplit(editedToSource(shown, atMs))
    const clip = event.target instanceof Element ? event.target.closest<HTMLElement>('.ed-clip') : null
    onSelectClip(clip ? Number(clip.dataset.index) : null)
    scrubbing.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    onSeek(editedToSource(shown, msAt(event.clientX)))
  }

  const inner = Math.max(viewport.width, xOf(totalMs) + PAD)
  return <section className="ed-timeline" aria-label="Timeline">
    <div className="ed-timeline-bar">
      <output className="ed-time">{formatTimestamp(editedMs)} / {formatTimestamp(totalMs)}</output>
      <span className="review-muted">{shown.length} clip{shown.length === 1 ? '' : 's'} · {formatTimestamp(durationMs - totalMs)} cut</span>
      <div className="ed-tools" role="group" aria-label="Timeline tool">
        <Button variant={tool === 'select' ? 'secondary' : 'ghost'} size="sm" aria-pressed={tool === 'select'} title="Select clips (A)" onClick={() => onTool('select')}><MousePointer2 /> Select <kbd>A</kbd></Button>
        <Button variant={tool === 'blade' ? 'secondary' : 'ghost'} size="sm" aria-pressed={tool === 'blade'} title="Blade: click a clip to split it (X)" onClick={() => onTool('blade')}><Scissors /> Blade <kbd>X</kbd></Button>
        {selectedClip >= 0 && <Button variant="ghost" size="sm" title="Delete the selected clip (⌫)" onClick={onDeleteClip}><Trash2 /> Delete clip <kbd>⌫</kbd></Button>}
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
          if (tool === 'blade') setBladeMs(msAt(event.clientX))
          else if (scrubbing.current) onSeek(editedToSource(shown, msAt(event.clientX)))
        }}
        onPointerLeave={() => setBladeMs(null)}
        onPointerUp={() => { scrubbing.current = false }}>
        <div className="ed-ruler">{ticks.map((ms) => <span key={ms} style={{ left: xOf(ms) }}>{formatTimestamp(ms)}</span>)}</div>
        <div className="ed-markers">{markers.map((m) => {
          const start = m.anchor.kind === 'point' ? m.anchor.atMs : m.anchor.startMs
          const left = xOf(sourceToEdited(shown, start))
          const width = m.anchor.kind === 'range' ? Math.max(3, xOf(sourceToEdited(shown, m.anchor.endMs)) - left) : undefined
          return <Button key={m.id} type="button" variant="ghost" size="icon-xs" className="ed-marker" data-range={width !== undefined || undefined} data-cut={clipIndexAt(shown, start) < 0 || undefined}
            data-status={m.status} style={{ left, width }} title={`${formatTimestamp(start)} · ${m.body}`} aria-label={`Comment at ${formatTimestamp(start)}: ${m.body}`}
            onPointerDown={(event) => event.stopPropagation()} onClick={() => onSeek(start)} />
        })}</div>
        <div className="ed-track">
          <canvas ref={canvas} className="ed-wave" style={{ left: viewport.left, width: viewport.width }} />
          {placed.map((clip, index) => <div key={index} className="ed-clip" data-index={index} data-selected={selectedClip === index || undefined} data-dragging={drag?.index === index || undefined}
            style={{ left: xOf(clip.atMs), width: Math.max(2, (clip.endMs - clip.startMs) * pxPerMs) }}
            title={`Source ${formatTimestamp(clip.startMs)}–${formatTimestamp(clip.endMs)}`}>
            {(['start', 'end'] as const).map((edge) => <span key={edge} className="ed-handle" data-edge={edge} role="slider"
              aria-label={`${edge === 'start' ? 'Start' : 'End'} of clip ${index + 1}`} aria-valuenow={edge === 'start' ? clip.startMs : clip.endMs}
              onPointerDown={(event) => drag === null && startTrim(event, index, edge)} onPointerMove={moveTrim} onPointerUp={endTrim} onPointerCancel={() => setDrag(null)} />)}
          </div>)}
        </div>
        {tool === 'blade' && bladeMs !== null && <div className="ed-blade-line" style={{ left: xOf(bladeMs) }} />}
        <div className="ed-playhead" style={{ left: xOf(editedMs) }} />
      </div>
    </div>
  </section>
})
