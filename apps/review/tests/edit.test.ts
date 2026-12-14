import { describe, expect, it } from 'vitest'
import {
  canvasSize, captionCues, correct, editedAt, placement, resizeVideo, videoBox, insertSection, withDefaults, locate, moveSection, nextPlayable, parseEdit, placedClips, positionAt, totalMs, withClips, type Edit,
} from '../shared/edit.ts'

// A 10s main recording cut to two clips, then a 4s call to action kept whole.
const edit: Edit = withDefaults({
  sections: [
    { sourceId: 'main', clips: [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 6000 }] },
    { sourceId: 'cta', clips: [{ startMs: 0, endMs: 4000 }] },
  ],
  overlays: [],
})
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

  it('speeds video overlays up, so they hold less screen time, and keeps 1x edits unchanged', () => {
    const fast = parseEdit({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 1000 }] }], overlays: [{ ...overlay, content: { ...overlay.content, offsetMs: 0, speed: 8 } }] }, limits)
    expect(fast.overlays[0]).toMatchObject({ durationMs: 500, content: { speed: 8 } })
    const plain = parseEdit({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 1000 }] }], overlays: [{ ...overlay, content: { ...overlay.content, speed: 1 } }] }, limits)
    expect(plain.overlays[0]!.content).not.toHaveProperty('speed')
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

describe('captions from the script', () => {
  const words = [
    { text: 'So', startMs: 1000, endMs: 1200 }, { text: 'um', startMs: 1300, endMs: 1500 }, { text: 'this', startMs: 1600, endMs: 1800 },
    { text: 'is', startMs: 1900, endMs: 2000 }, { text: 'Glendy.', startMs: 2100, endMs: 2600 }, { text: 'Gone', startMs: 3200, endMs: 3500 },
    { text: 'Follow', startMs: 5200, endMs: 5600 },
  ]
  const transcript = new Map([['main', words], ['cta', [{ text: 'Subscribe', startMs: 100, endMs: 600 }]]])

  it('captions only the kept words, in edited time, across sections, breaking at sentence ends', () => {
    const cues = captionCues(edit, transcript)
    expect(cues.map((c) => c.text)).toEqual(['So um this is', 'Glendy.', 'Follow', 'Subscribe'])
    expect(cues[0]).toMatchObject({ atMs: 0 })
    expect(cues[2]!.atMs).toBe(2200)
    expect(cues[3]!.atMs).toBe(3100)
    expect(cues.every((c, i) => c.endMs > c.atMs && c.endMs <= (cues[i + 1]?.atMs ?? Infinity))).toBe(true)
  })

  it('corrected words change the captions but not their timing; a blank correction hides a word', () => {
    const fixed = correct(correct(edit, 'main', [4], 'Glendee.'), 'main', [1], '')
    const cues = captionCues(fixed, transcript)
    expect(cues.map((c) => c.text)).toEqual(['So this is Glendee.', 'Follow', 'Subscribe'])
    expect(cues.map((c) => c.atMs)).toEqual(captionCues(edit, transcript).filter((c) => c.text !== 'Glendy.').map((c) => c.atMs))
    expect(correct(edit, 'main', [0, 1], 'Okay so').corrections.main).toEqual({ 0: 'Okay', 1: 'so' })
    expect(correct(edit, 'main', [0, 1, 2], 'gonna').corrections.main).toEqual({ 0: 'gonna', 1: '', 2: '' })
    expect(captionCues({ ...edit, captions: { ...edit.captions, on: false } }, transcript).length).toBeGreaterThan(0)
  })

  it('parses captions and corrections, and fills them in for edits saved before captions existed', () => {
    const clips = [{ startMs: 0, endMs: 1000 }]
    const parsed = parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [], captions: { on: false, box: { x: 0, y: 0.5, w: 1 } }, corrections: { main: { 4: ' Glendee. ' } } }, limits)
    expect(parsed).toMatchObject({ captions: { on: false }, corrections: { main: { 4: 'Glendee.' } } })
    expect(parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [] }, limits).captions.on).toBe(true)
    expect(() => parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [], corrections: { other: { 1: 'x' } } }, limits)).toThrow(/project sources/)
    expect(() => parseEdit({ sections: [{ sourceId: 'main', clips }], overlays: [], corrections: { main: { x: 'y' } } }, limits)).toThrow(/word index/)
  })
})

describe('frame', () => {
  const wide = { durationMs: 1000, fpsNum: 30, fpsDen: 1, hasAudio: true, width: 1920, height: 1080 }
  const pillarboxed = { ...wide, picture: { x: 656, y: 0, w: 608, h: 1080 } }

  it('keeps a full-frame recording at its own size and drops black bars from a pillarboxed one', () => {
    expect(canvasSize({ aspect: 'auto', video: null }, wide)).toEqual({ width: 1920, height: 1080 })
    expect(canvasSize({ aspect: 'auto', video: null }, pillarboxed)).toEqual({ width: 1080, height: 1920 })
    expect(canvasSize({ aspect: '9:16', video: null }, wide)).toEqual({ width: 1080, height: 1920 })
    expect(canvasSize({ aspect: '1:1', video: null }, wide)).toEqual({ width: 1080, height: 1080 })
  })

  it('fills the frame with the picture, centered, and crops only what shows', () => {
    const canvas = { width: 1080, height: 1920 }
    const box = videoBox({ aspect: '9:16', video: null }, canvas, pillarboxed)
    expect(placement(box, canvas, pillarboxed)).toEqual({ crop: { x: 656, y: 0, w: 608, h: 1080 }, at: { x: 0, y: 0, w: 1080, h: 1920 } })
    // Shrunk to half width at the top left, the whole recording shows in the top-left quarter of the width.
    expect(placement({ x: 0, y: 0, w: 0.5 }, canvas, wide)).toEqual({ crop: { x: 0, y: 0, w: 1920, h: 1080 }, at: { x: 0, y: 0, w: 540, h: 304 } })
    expect(placement({ x: 1.5, y: 0, w: 0.5 }, canvas, wide)).toBeNull()
  })

  it('zooms about the center', () => {
    const canvas = { width: 1080, height: 1920 }
    const box = { x: 0, y: 0.4, w: 1 }
    const zoomed = resizeVideo(box, 2, canvas, wide)
    const center = (b: typeof box) => [b.x + b.w / 2, b.y + (b.w * 1080 * 1080) / 1920 / 1920 / 2]
    expect(center(zoomed)[0]).toBeCloseTo(center(box)[0]!, 9)
    expect(center(zoomed)[1]).toBeCloseTo(center(box)[1]!, 9)
    expect(resizeVideo(box, 99, canvas, wide).w).toBe(4)
  })

  it('reads the frame from saved edits, defaulting older ones, and refuses an unknown shape', () => {
    const limits = new Map([['main', { kind: 'video' as const, durationMs: 10_000 }]])
    const sections = [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 1000 }] }]
    expect(parseEdit({ sections, overlays: [] }, limits).frame).toEqual({ aspect: 'auto', video: null })
    expect(parseEdit({ sections, overlays: [], frame: { aspect: '9:16', video: { x: -1, y: 0, w: 3 } } }, limits).frame).toEqual({ aspect: '9:16', video: { x: -1, y: 0, w: 3 } })
    expect(() => parseEdit({ sections, overlays: [], frame: { aspect: '4:3', video: null } }, limits)).toThrow(/frame.aspect/)
  })
})
