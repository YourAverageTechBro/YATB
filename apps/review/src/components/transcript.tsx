import { memo, useEffect, useMemo, useRef } from 'react'
import { Button } from '@yatb/ui/button'
import type { Token } from '../../shared/edl.ts'

export type Selection = Readonly<{ anchor: number; focus: number }>
type Props = Readonly<{
  tokens: readonly Token[]
  kept: readonly boolean[]
  current: number
  follow: boolean
  selection: Selection | null
  showCuts: boolean
  onSelect: (selection: Selection | null) => void
  onSeek: (sourceMs: number) => void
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

function indexOf(target: EventTarget | null): number | null {
  const el = target instanceof Element ? target.closest<HTMLElement>('[data-i]') : null
  return el ? Number(el.dataset.i) : null
}

export const Transcript = memo(function Transcript({ tokens, kept, current, follow, selection, showCuts, onSelect, onSeek }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const drag = useRef<{ anchor: number; moved: boolean; shift: boolean } | null>(null)
  const blocks = useMemo(() => paragraphs(tokens), [tokens])
  const [lo, hi] = selection ? [Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus)] : [-1, -2]

  useEffect(() => {
    if (!follow || current < 0) return
    root.current?.querySelector(`[data-i="${current}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [current, follow])

  useEffect(() => {
    const up = () => {
      const state = drag.current
      drag.current = null
      if (state && !state.moved && !state.shift) {
        onSelect(null)
        onSeek(tokens[state.anchor]!.startMs)
      }
    }
    window.addEventListener('pointerup', up)
    return () => window.removeEventListener('pointerup', up)
  }, [tokens, onSelect, onSeek])

  function down(event: React.PointerEvent) {
    const i = indexOf(event.target)
    if (i === null || event.button !== 0) return
    event.preventDefault()
    if (event.shiftKey) {
      onSelect({ anchor: selection?.anchor ?? Math.max(0, current), focus: i })
      drag.current = { anchor: i, moved: true, shift: true }
      return
    }
    drag.current = { anchor: i, moved: false, shift: false }
  }

  function over(event: React.PointerEvent) {
    const state = drag.current
    const i = indexOf(event.target)
    if (!state || i === null || state.shift) return
    if (i !== state.anchor || state.moved) {
      state.moved = true
      onSelect({ anchor: state.anchor, focus: i })
    }
  }

  function render(i: number) {
    const token = tokens[i]!
    return <span key={i} data-i={i} className="ed-token" data-gap={token.gap || undefined} data-cut={!kept[i] || undefined}
      data-current={i === current || undefined} data-selected={(i >= lo && i <= hi) || undefined}>{token.gap ? `⏸ ${token.text}` : token.text}</span>
  }

  function renderParagraph(indices: number[]) {
    if (showCuts) return indices.map((i) => [render(i), ' '])
    const out: React.ReactNode[] = []
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k]!
      if (kept[i]) { out.push(render(i), ' '); continue }
      let end = k
      while (end + 1 < indices.length && !kept[indices[end + 1]!]) end++
      const run = indices.slice(k, end + 1)
      const count = run.filter((j) => !tokens[j]!.gap).length
      out.push(<Button type="button" variant="ghost" size="xs" key={`cut-${i}`} className="ed-cut-pill" data-selected={(i >= lo && i <= hi) || undefined}
        title={run.map((j) => tokens[j]!.text).join(' ')}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => onSelect({ anchor: run[0]!, focus: run.at(-1)! })}>{count > 0 ? `${count} cut word${count === 1 ? '' : 's'}` : 'cut pause'}</Button>, ' ')
      k = end
    }
    return out
  }

  return <div ref={root} className="ed-transcript" onPointerDown={down} onPointerOver={over} aria-label="Transcript"
    onDoubleClick={(event) => { const i = indexOf(event.target); if (i !== null) onSelect({ anchor: i, focus: i }) }}>
    {blocks.map((indices) => <p key={indices[0]}>{renderParagraph(indices)}</p>)}
  </div>
})
