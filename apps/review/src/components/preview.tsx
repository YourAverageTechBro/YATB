import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { activeOverlays, canvasSize, editedAt, nextPlayable, videoBox, type Box, type Cue, type Edit, type Overlay, type Pos } from '../../shared/edit.ts'
import { clipIndexAt, playableSource } from '../../shared/edl.ts'
import type { SourceInfo } from '../api.ts'
import { captionImage, textImage } from '../text-image.ts'

export type PreviewHandle = Readonly<{ seek: (pos: Pos) => void; toggle: () => void }>
type Props = Readonly<{
  ref: React.Ref<PreviewHandle>
  edit: Edit
  sources: ReadonlyMap<string, SourceInfo>
  pos: Pos
  cues: readonly Cue[]
  playing: boolean
  selectedOverlay: string | null
  onPos: (pos: Pos) => void
  onPlaying: (playing: boolean) => void
  onSelectOverlay: (id: string | null) => void
  onOverlayBox: (id: string, box: Box) => void
}>
type BoxDrag = Readonly<{ id: string; mode: 'move' | 'resize'; startX: number; startY: number; from: Box; box: Box; moved: boolean }>

// Seek a little before a clip ends, so the frame after a cut point is never shown.
const LOOKAHEAD_MS = 20

export function outputFrame(edit: Edit, sources: ReadonlyMap<string, SourceInfo>): { width: number; height: number } {
  const probe = sources.get(edit.sections[0]?.sourceId ?? '')?.probe
  return probe ? canvasSize(edit.frame, probe) : { width: 1080, height: 1920 }
}

export function overlayImage(overlay: Overlay, frameWidth: number): string | null {
  return overlay.content.kind === 'text' ? textImage(overlay.content.text, overlay.box.w * frameWidth) : null
}

// Each recording in the script has its own <video>; playback hands off between them at section boundaries.
export const CAPTIONS_ID = 'captions'
// The recordings themselves, selectable like an overlay so they can be moved and resized on the frame.
export const VIDEO_ID = 'video'

export function Preview({ ref, edit, sources, pos, cues, playing, selectedOverlay, onPos, onPlaying, onSelectOverlay, onOverlayBox }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const videos = useRef(new Map<string, HTMLVideoElement>())
  const overlayVideos = useRef(new Map<string, HTMLVideoElement>())
  const [stage, setStage] = useState({ width: 0, height: 0 })
  const [boxDrag, setBoxDrag] = useState<BoxDrag | null>(null)
  const frame = outputFrame(edit, sources)
  const editRef = useRef(edit)
  editRef.current = edit
  const posRef = useRef(pos)
  posRef.current = pos
  const sectionIds = [...new Set(edit.sections.map((s) => s.sourceId))]
  const activeId = edit.sections[pos.section]?.sourceId
  const editedMs = editedAt(edit, pos)

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const scale = Math.min((el.clientWidth - 32) / frame.width, (el.clientHeight - 32) / frame.height)
      setStage({ width: Math.max(0, frame.width * scale), height: Math.max(0, frame.height * scale) })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [frame.width, frame.height])

  const videoAt = (section: number) => videos.current.get(editRef.current.sections[section]?.sourceId ?? '')

  function seek(next: Pos, play = playing) {
    const previous = videoAt(posRef.current.section)
    const media = videoAt(next.section)
    if (!media) return
    if (previous && previous !== media) previous.pause()
    media.currentTime = next.sourceMs / 1000
    if (play && media.paused) void media.play().catch(() => onPlaying(false))
    posRef.current = next
    onPos(next)
  }

  function toggle() {
    if (playing) { videoAt(posRef.current.section)?.pause(); return onPlaying(false) }
    const start = nextPlayable(editRef.current, posRef.current) ?? nextPlayable(editRef.current, { section: 0, sourceMs: -1 })
    if (!start) return
    seek(start, true)
    onPlaying(true)
  }

  useImperativeHandle(ref, () => ({ seek: (next) => seek(next), toggle }))

  // While playing, jump over cut spans and on into the next section, so the preview plays the edit without a render.
  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = () => {
      const { section } = posRef.current
      const clips = editRef.current.sections[section]?.clips ?? []
      const media = videoAt(section)
      if (!media) return onPlaying(false)
      const at = media.currentTime * 1000
      const inside = clipIndexAt(clips, at)
      const target = inside < 0 ? playableSource(clips, at) : clipIndexAt(clips, at + LOOKAHEAD_MS) === inside ? at : playableSource(clips, clips[inside]!.endMs)
      if (target === null) {
        const next = nextPlayable(editRef.current, { section: section + 1, sourceMs: -1 })
        if (!next) {
          media.pause()
          onPlaying(false)
          posRef.current = { section, sourceMs: clips.at(-1)?.endMs ?? at }
          return onPos(posRef.current)
        }
        seek(next, true)
      } else if (target > at + LOOKAHEAD_MS) {
        // A blade split runs straight into the next clip, so seek only across a real cut.
        media.currentTime = target / 1000
        posRef.current = { section, sourceMs: target }
        onPos(posRef.current)
      } else {
        posRef.current = { section, sourceMs: at }
        onPos(posRef.current)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing])

  // Overlay b-roll follows the edit clock: it plays while the edit plays and holds the right frame while paused.
  useEffect(() => {
    for (const overlay of edit.overlays) {
      const media = overlayVideos.current.get(overlay.id)
      if (!media || overlay.content.kind !== 'media') continue
      const speed = overlay.content.speed ?? 1
      const want = (overlay.content.offsetMs + (editedMs - overlay.atMs) * speed) / 1000
      // Browsers cap playbackRate at 16; past that the drift check below seeks to keep up.
      if (media.playbackRate !== Math.min(speed, 16)) media.playbackRate = Math.min(speed, 16)
      if (Math.abs(media.currentTime - want) > (playing ? 0.3 : 0.04)) media.currentTime = want
      if (playing && media.paused) void media.play().catch(() => {})
      if (!playing && !media.paused) media.pause()
    }
  })

  function startBoxDrag(event: React.PointerEvent, overlay: Pick<Overlay, 'id' | 'box'>, mode: BoxDrag['mode']) {
    if (event.button !== 0) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    onSelectOverlay(overlay.id)
    setBoxDrag({ id: overlay.id, mode, startX: event.clientX, startY: event.clientY, from: overlay.box, box: overlay.box, moved: false })
  }

  function moveBoxDrag(event: React.PointerEvent) {
    if (!boxDrag || stage.width === 0) return
    const dx = (event.clientX - boxDrag.startX) / stage.width
    const dy = (event.clientY - boxDrag.startY) / stage.height
    const { from } = boxDrag
    const box = boxDrag.mode === 'move' ? { ...from, x: from.x + dx, y: from.y + dy } : { ...from, w: Math.max(0.05, Math.min(2, from.w + dx)) }
    setBoxDrag({ ...boxDrag, box, moved: boxDrag.moved || Math.hypot(event.clientX - boxDrag.startX, event.clientY - boxDrag.startY) > 3 })
  }

  function endBoxDrag() {
    // A click on the video without a drag plays or pauses, as before it could be moved.
    if (boxDrag?.id === VIDEO_ID && !boxDrag.moved) toggle()
    if (boxDrag?.moved && JSON.stringify(boxDrag.box) !== JSON.stringify(boxDrag.from)) {
      const round = (n: number) => Math.round(n * 10_000) / 10_000
      onOverlayBox(boxDrag.id, { x: round(boxDrag.box.x), y: round(boxDrag.box.y), w: round(boxDrag.box.w) })
    }
    setBoxDrag(null)
  }

  const visible = activeOverlays(edit, editedMs)
  const cue = edit.captions.on ? cues.find((c) => editedMs >= c.atMs && editedMs < c.endMs) : undefined
  const captionBox = boxDrag?.id === CAPTIONS_ID ? boxDrag.box : edit.captions.box
  const placed = (probe: SourceInfo['probe']) => {
    const b = boxDrag?.id === VIDEO_ID ? boxDrag.box : videoBox(edit.frame, frame, probe)
    return { box: b, style: { left: b.x * stage.width, top: b.y * stage.height, width: b.w * stage.width, height: (b.w * stage.width * probe.height) / probe.width } }
  }
  const activeProbe = sources.get(activeId ?? '')?.probe
  return <div ref={box} className="ed-video">
    <div className="ed-stage" style={{ width: stage.width, height: stage.height }} onPointerDown={() => onSelectOverlay(null)}>
      {sectionIds.map((id) => <video key={id} ref={(el) => { if (el) videos.current.set(id, el); else videos.current.delete(id) }}
        src={`/media/source/${id}`} preload="auto" playsInline data-active={id === activeId || undefined} aria-hidden={id !== activeId}
        style={sources.get(id) ? placed(sources.get(id)!.probe).style : undefined}
        onLoadedMetadata={(event) => { if (id === activeId) event.currentTarget.currentTime = posRef.current.sourceMs / 1000 }} />)}
      {activeProbe && (() => {
        const { box: b, style } = placed(activeProbe)
        return <div className="ed-overlay ed-video-layer" data-on data-selected={selectedOverlay === VIDEO_ID || undefined} data-overlay={VIDEO_ID} aria-label="Video"
          style={style} onPointerDown={(event) => startBoxDrag(event, { id: VIDEO_ID, box: b }, 'move')} onPointerMove={moveBoxDrag} onPointerUp={endBoxDrag} onPointerCancel={() => setBoxDrag(null)} />
      })()}
      {edit.overlays.map((raw) => {
        const overlay = boxDrag?.id === raw.id ? { ...raw, box: boxDrag.box } : raw
        const on = visible.some((o) => o.id === raw.id)
        const media = overlay.content.kind === 'media' ? sources.get(overlay.content.sourceId) : undefined
        return <div key={overlay.id} className="ed-overlay" data-on={on || undefined} data-selected={selectedOverlay === overlay.id || undefined}
          data-overlay={overlay.id} style={{ left: overlay.box.x * stage.width, top: overlay.box.y * stage.height, width: overlay.box.w * stage.width }}
          onPointerDown={(event) => startBoxDrag(event, overlay, 'move')} onPointerMove={moveBoxDrag} onPointerUp={endBoxDrag} onPointerCancel={() => setBoxDrag(null)}>
          {overlay.content.kind === 'text' ? <img alt={overlay.content.text} src={overlayImage(overlay, frame.width)!} draggable={false} />
            : media?.kind === 'image' ? <img alt={media.label} src={`/media/source/${media.id}`} draggable={false} />
            : media ? <video ref={(el) => { if (el) overlayVideos.current.set(overlay.id, el); else overlayVideos.current.delete(overlay.id) }}
              src={`/media/source/${media.id}`} muted playsInline preload="auto" aria-label={media.label} /> : null}
          {selectedOverlay === overlay.id && <span className="ed-overlay-resize" aria-label="Resize overlay" onPointerDown={(event) => startBoxDrag(event, overlay, 'resize')} />}
        </div>
      })}
      {edit.captions.on && <div className="ed-overlay ed-captions" data-on={cue !== undefined || undefined} data-selected={selectedOverlay === CAPTIONS_ID || undefined} data-overlay={CAPTIONS_ID}
        style={{ left: captionBox.x * stage.width, top: captionBox.y * stage.height, width: captionBox.w * stage.width }}
        onPointerDown={(event) => startBoxDrag(event, { id: CAPTIONS_ID, box: edit.captions.box }, 'move')} onPointerMove={moveBoxDrag} onPointerUp={endBoxDrag} onPointerCancel={() => setBoxDrag(null)}>
        <img alt={cue?.text ?? ''} aria-label="Caption" src={captionImage(cue?.text ?? '', captionBox.w * frame.width)} draggable={false} />
        {selectedOverlay === CAPTIONS_ID && <span className="ed-overlay-resize" aria-label="Resize captions" onPointerDown={(event) => startBoxDrag(event, { id: CAPTIONS_ID, box: edit.captions.box }, 'resize')} />}
      </div>}
    </div>
  </div>
}
