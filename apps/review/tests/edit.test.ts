import { describe, expect, it } from 'vitest'
import {
  editedAt, insertSection, locate, moveSection, nextPlayable, parseEdit, placedClips, positionAt, totalMs, withClips, type Edit,
} from '../shared/edit.ts'

// A 10s main recording cut to two clips, then a 4s call to action kept whole.
const edit: Edit = {
  sections: [
    { sourceId: 'main', clips: [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 6000 }] },
    { sourceId: 'cta', clips: [{ startMs: 0, endMs: 4000 }] },
  ],
  overlays: [],
}
const limits = new Map([
  ['main', { kind: 'video' as const, durationMs: 10_000 }],
  ['cta', { kind: 'video' as const, durationMs: 4000 }],
  ['logo', { kind: 'image' as const, durationMs: 0 }],
])

describe('script sections', () => {
  it('plays sections back to back in edited time', () => {
    expect(totalMs(edit)).toBe(7000)
    expect(placedClips(edit).map((c) => [c.sourceId, c.atMs])).toEqual([['main', 0], ['main', 2000], ['cta', 3000]])
    expect(positionAt(edit, 2500)).toEqual({ section: 0, sourceMs: 5500 })
    expect(positionAt(edit, 3500)).toEqual({ section: 1, sourceMs: 500 })
    expect(editedAt(edit, { section: 1, sourceMs: 500 })).toBe(3500)
    expect(positionAt(edit, 99_000)).toEqual({ section: 1, sourceMs: 4000 })
  })

  it('playback skips cuts, then runs into the next section, then stops', () => {
    expect(nextPlayable(edit, { section: 0, sourceMs: 3500 })).toEqual({ section: 0, sourceMs: 5000 })
    expect(nextPlayable(edit, { section: 0, sourceMs: 6000 })).toEqual({ section: 1, sourceMs: 0 })
    expect(nextPlayable(edit, { section: 1, sourceMs: 4000 })).toBeNull()
  })

  it('places a recording moment where it plays now, and a cut moment at its cut point', () => {
    expect(locate(edit, 'cta', 1000)).toBe(4000)
    expect(locate(edit, 'main', 4000)).toBe(2000)
    expect(locate(edit, 'broll', 0)).toBeNull()
  })

  it('removing the last clip of a section drops the section; sections reorder and insert', () => {
    expect(withClips(edit, 1, []).sections.map((s) => s.sourceId)).toEqual(['main'])
    expect(moveSection(edit, 1, 0).sections.map((s) => s.sourceId)).toEqual(['cta', 'main'])
    expect(insertSection(edit, 1, { sourceId: 'cta', clips: [{ startMs: 0, endMs: 1000 }] }).sections.map((s) => s.sourceId)).toEqual(['main', 'cta', 'cta'])
  })
})

describe('parsing an edit from the browser', () => {
  const overlay = { id: 'o1', atMs: 100, durationMs: 2000, box: { x: 0.1, y: 0.1, w: 0.5 }, content: { kind: 'media', sourceId: 'cta', offsetMs: 3000 } }

  it('clamps clips to the recording and video overlays to their media', () => {
    const parsed = parseEdit({ sections: [{ sourceId: 'cta', clips: [{ startMs: -50, endMs: 9000 }] }], overlays: [overlay] }, limits)
    expect(parsed.sections[0]!.clips).toEqual([{ startMs: 0, endMs: 4000 }])
    expect(parsed.overlays[0]).toMatchObject({ durationMs: 1000 })
  })

  it('rejects foreign sources, image sections, empty edits, and bad overlays', () => {
    const clips = [{ startMs: 0, endMs: 1000 }]
    expect(() => parseEdit({ sections: [{ sourceId: 'elsewhere', clips }], overlays: [] }, limits)).toThrow(/video source of this project/)
    expect(() => parseEdit({ sections: [{ sourceId: 'logo', clips }], overlays: [] }, limits)).toThrow(/video source/)
    expect(() => parseEdit({ sections: [], overlays: [] }, limits)).toThrow(/at least one clip/)
    expect(() => parseEdit({ sections: [{ sourceId: 'main', clips: [{ startMs: 5, endMs: 1 }] }], overlays: [] }, limits)).toThrow(/startMs < endMs/)
    expect(() => parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [{ ...overlay, content: { kind: 'text', text: ' ' } }] }, limits)).toThrow(/text/)
    expect(() => parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [{ ...overlay, content: { kind: 'media', sourceId: 'nope', offsetMs: 0 } }] }, limits)).toThrow(/project sources/)
  })
})
