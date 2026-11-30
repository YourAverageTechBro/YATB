import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef } from 'react'
import { Button } from '@yatb/ui/button'
import { formatTimestamp } from '../../shared/domain.ts'
import type { Token } from '../../shared/edl.ts'

// Indices are per section: a selection never spans two recordings.
export type Selection = Readonly<{ section: number; anchor: number; focus: number }>
// `texts` is what each token reads as after Thomas's corrections; `edited` marks the corrected ones.
export type TranscriptSection = Readonly<{ label: string; keptMs: number; durationMs: number; tokens: readonly Token[] | null; status: string; kept: readonly boolean[]; texts: readonly string[]; edited: readonly boolean[] }>
type Props = Readonly<{
  sections: readonly TranscriptSection[]
  current: Readonly<{ section: number; index: number }>
  follow: boolean
  selection: Selection | null
  showCuts: boolean
  onSelect: (selection: Selection | null) => void
  onSeek: (section: number, sourceMs: number) => void
  onMoveSection: (section: number, to: number) => void
  onRemoveSection: (section: number) => void
}>

const PARAGRAPH_GAP_MS = 1500
const PARAGRAPH_WORDS = 30

// Break at long pauses, or at a sentence end once a paragraph is long enough to read as one.
function paragraphs(tokens: readonly Token[]): number[][] {
  const result: number[][] = [[]]
  tokens.forEach((token, i) => {
    const paragraph = result.at(-1)!
    paragraph.push(i)
    const long = token.gap && token.endMs - token.startMs >= PARAGRAPH_GAP_MS
    if (long || (paragraph.length >= PARAGRAPH_WORDS && /[.?!]$/.test(token.text))) result.push([])
  })
  return result.filter((p) => p.length > 0)
}

function tokenAt(target: EventTarget | null): { section: number; index: number } | null {
  const el = target instanceof Element ? target.closest<HTMLElement>('[data-i]') : null
  return el ? { section: Number(el.dataset.s), index: Number(el.dataset.i) } : null
}

export const Transcript = memo(function Transcript({ sections, current, follow, selection, showCuts, onSelect, onSeek, onMoveSection, onRemoveSection }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const drag = useRef<{ section: number; anchor: number; moved: boolean; shift: boolean } | null>(null)
  const blocks = useMemo(() => sections.map((s) => (s.tokens ? paragraphs(s.tokens) : [])), [sections])

  useEffect(() => {
    if (!follow || current.index < 0) return
    root.current?.querySelector(`[data-s="${current.section}"][data-i="${current.index}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [current.section, current.index, follow])

  useEffect(() => {
    const up = () => {
      const state = drag.current
      drag.current = null
      const token = state && sections[state.section]?.tokens?.[state.anchor]
      if (state && token && !state.moved && !state.shift) {
        onSelect(null)
        onSeek(state.section, token.startMs)
      }
    }
    window.addEventListener('pointerup', up)
    return () => window.removeEventListener('pointerup', up)
  }, [sections, onSelect, onSeek])

  function down(event: React.PointerEvent) {
    const at = tokenAt(event.target)
    if (!at || event.button !== 0) return
    // Preventing the default keeps text selection off but also keeps focus where it was, often a header button that would
    // then swallow Enter or Space. Words take the keyboard instead.
    event.preventDefault()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    if (event.shiftKey) {
      const anchor = selection?.section === at.section ? selection.anchor : current.section === at.section ? Math.max(0, current.index) : at.index
      onSelect({ section: at.section, anchor, focus: at.index })
      drag.current = { section: at.section, anchor: at.index, moved: true, shift: true }
      return
    }
    drag.current = { section: at.section, anchor: at.index, moved: false, shift: false }
  }

  function over(event: React.PointerEvent) {
    const state = drag.current
    const at = tokenAt(event.target)
    if (!state || !at || state.shift || at.section !== state.section) return
    if (at.index !== state.anchor || state.moved) {
      state.moved = true
      onSelect({ section: state.section, anchor: state.anchor, focus: at.index })
    }
  }

  function renderSection(s: number) {
    const { tokens, kept, texts, edited } = sections[s]!
    if (!tokens) return null
    const [lo, hi] = selection?.section === s ? [Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus)] : [-1, -2]
    const render = (i: number) => {
      const token = tokens[i]!
      return <span key={i} data-s={s} data-i={i} className="ed-token" data-gap={token.gap || undefined} data-cut={!kept[i] || undefined}
        data-current={(current.section === s && i === current.index) || undefined} data-selected={(i >= lo && i <= hi) || undefined}
        data-edited={edited[i] || undefined} data-blank={(!token.gap && !texts[i]) || undefined} title={edited[i] ? `Heard: ${token.text}` : undefined}>{token.gap ? `⏸ ${token.text}` : texts[i] || token.text}</span>
    }
    return blocks[s]!.map((indices) => {
      if (showCuts) return <p key={indices[0]}>{indices.map((i) => [render(i), ' '])}</p>
      const out: React.ReactNode[] = []
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k]!
        if (kept[i]) { out.push(render(i), ' '); continue }
        let end = k
        while (end + 1 < indices.length && !kept[indices[end + 1]!]) end++
        const run = indices.slice(k, end + 1)
        const count = run.filter((j) => !tokens[j]!.gap).length
        out.push(<Button type="button" variant="ghost" size="xs" key={`cut-${i}`} className="ed-cut-pill" data-selected={(i >= lo && i <= hi) || undefined}
          title={run.map((j) => texts[j]).join(' ')}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => onSelect({ section: s, anchor: run[0]!, focus: run.at(-1)! })}>{count > 0 ? `${count} cut word${count === 1 ? '' : 's'}` : 'cut pause'}</Button>, ' ')
        k = end
      }
      return <p key={indices[0]}>{out}</p>
    })
  }

  return <div ref={root} className="ed-transcript" onPointerDown={down} onPointerOver={over} aria-label="Transcript"
    onDoubleClick={(event) => { const at = tokenAt(event.target); if (at) onSelect({ section: at.section, anchor: at.index, focus: at.index }) }}>
    {sections.map((section, s) => <section key={s} className="ed-section" aria-label={`Script section ${s + 1}: ${section.label}`}>
      <header className="ed-section-head" onPointerDown={(event) => event.stopPropagation()}>
        <span className="ed-section-swatch" data-hue={s % 6} />
        <strong>{section.label}</strong>
        <span className="review-muted">{formatTimestamp(section.keptMs)} kept of {formatTimestamp(section.durationMs)}</span>
        {sections.length > 1 && <span className="ed-section-actions">
          <Button variant="ghost" size="icon-xs" aria-label={`Move ${section.label} up`} disabled={s === 0} onClick={() => onMoveSection(s, s - 1)}><ArrowUp /></Button>
          <Button variant="ghost" size="icon-xs" aria-label={`Move ${section.label} down`} disabled={s === sections.length - 1} onClick={() => onMoveSection(s, s + 1)}><ArrowDown /></Button>
          <Button variant="ghost" size="icon-xs" aria-label={`Remove ${section.label} from the script`} onClick={() => onRemoveSection(s)}><X /></Button>
        </span>}
      </header>
      {section.tokens ? renderSection(s)
        : section.status === 'failed' ? <p role="alert" className="review-error">Transcription failed.</p>
        : section.status === 'silent' ? <p className="review-muted">No audio to transcribe. Trim it on the timeline.</p>
        : <p className="ed-transcribing"><span className="ed-spinner" aria-hidden="true" /> <span className="review-muted">Transcribing with whisper… word timings are cached after the first run.</span></p>}
    </section>)}
  </div>
})
