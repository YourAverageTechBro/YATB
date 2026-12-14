import { describe, expect, it } from 'vitest'
import { captionPlaylist, exportPlan, wordsFromWhisper, type RenderSource } from '../server/media.ts'
import { withDefaults } from '../shared/edit.ts'

const probe = { durationMs: 10_000, fpsNum: 30, fpsDen: 1, hasAudio: true, width: 1080, height: 1920 }
const sources = new Map<string, RenderSource>([
  ['main', { filePath: '/m.mp4', kind: 'video', probe }],
  ['cta', { filePath: '/c.mp4', kind: 'video', probe: { ...probe, width: 1920, height: 1080, hasAudio: false } }],
  ['logo', { filePath: '/logo.png', kind: 'image', probe: { ...probe, durationMs: 0, hasAudio: false } }],
])

describe('whisper words', () => {
  it('joins punctuation and continuation tokens onto the word before, and drops non-speech tags', () => {
    const words = wordsFromWhisper({ transcription: [
      { offsets: { from: 0, to: 300 }, text: ' Not' },
      { offsets: { from: 300, to: 500 }, text: ' enough' },
      { offsets: { from: 500, to: 600 }, text: '...' },
      { offsets: { from: 600, to: 700 }, text: ' [BLANK_AUDIO]' },
      { offsets: { from: 650, to: 900 }, text: ' people' },
      { offsets: { from: 900, to: 950 }, text: "'s" },
    ] })
    expect(words).toEqual([
      { text: 'Not', startMs: 0, endMs: 300 },
      { text: 'enough...', startMs: 300, endMs: 600 },
      { text: "people's", startMs: 650, endMs: 950 },
    ])
  })
})

describe('export plan', () => {
  it('snaps cuts to frames, keeps whole frames, and crossfades audio without losing duration', () => {
    const { filter, durationMs } = exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 1010 }, { startMs: 2000, endMs: 3000 }] }], overlays: [] }), sources, new Map())
    expect(filter).toContain("select='(gte(t,-0.016667)*lt(t,0.983333)+gte(t,1.983333)*lt(t,2.983333))'")
    expect(filter).toContain('[s0as0]atrim=start=0.000000:end=1.012000')
    expect(filter).toContain('[s0a0][s0a1]acrossfade=d=0.012')
    expect(durationMs).toBeCloseTo(2000, 6)
  })

  it('joins sections into the first frame size, each recording filling it, with silence for a recording without audio', () => {
    const { inputs, filter } = exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 1000 }] }, { sourceId: 'cta', clips: [{ startMs: 0, endMs: 500 }] }], overlays: [] }), sources, new Map())
    expect(inputs).toEqual([['-i', '/m.mp4'], ['-i', '/c.mp4']])
    expect(filter).toContain('[1:v]fps=30/1,')
    expect(filter).toContain('crop=1080:1920:0:0,scale=1080:1920,pad=1080:1920:0:0:black,setsar=1,format=yuv420p[v0]')
    // The 16:9 call to action fills the 9:16 frame: its center 608 columns, scaled up.
    expect(filter).toContain('crop=608:1080:656:0,scale=1080:1920,pad=1080:1920:0:0:black,setsar=1,format=yuv420p[v1]')
    expect(filter).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=0.500000[a1]')
    expect(filter).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[base][a]')
  })

  it('frames a pillarboxed recording without its bars, and renders a video moved off the frame as black', () => {
    const obs = new Map<string, RenderSource>([['obs', { filePath: '/obs.mp4', kind: 'video', probe: { ...probe, width: 1920, height: 1080, picture: { x: 656, y: 0, w: 608, h: 1080 } } }]])
    const clips = [{ startMs: 0, endMs: 1000 }]
    expect(exportPlan(withDefaults({ sections: [{ sourceId: 'obs', clips }], overlays: [] }), obs, new Map()).filter)
      .toContain('crop=608:1080:656:0,scale=1080:1920,pad=1080:1920:0:0:black')
    const away = withDefaults({ sections: [{ sourceId: 'obs', clips }], overlays: [], frame: { aspect: '16:9', video: { x: 2, y: 0, w: 1 } } })
    expect(exportPlan(away, obs, new Map()).filter).toContain('scale=1920:1080,drawbox=c=black:t=fill')
  })

  it('draws media and text overlays on top only while they are on screen', () => {
    const overlays = [
      { id: 'b', atMs: 500, durationMs: 1000, box: { x: 0.5, y: 0.25, w: 0.5 }, content: { kind: 'media' as const, sourceId: 'cta', offsetMs: 2000 } },
      { id: 't', atMs: 0, durationMs: 800, box: { x: 0, y: 0, w: 1 }, content: { kind: 'text' as const, text: 'Hi' } },
    ]
    const { inputs, filter } = exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 2000 }] }], overlays }), sources, new Map([['t', '/t.png']]))
    expect(inputs.slice(1)).toEqual([['-i', '/c.mp4'], ['-loop', '1', '-t', '0.800000', '-i', '/t.png']])
    expect(filter).toContain('[1:v]trim=start=2.000000:duration=1.000000,scale=540:-2,format=yuva420p,setpts=PTS-STARTPTS+0.500000/TB[o0]')
    expect(filter).toContain("[base][o0]overlay=x=540:y=480:eof_action=repeat:enable='between(t,0.500000,1.500000)'[ov0]")
    expect(filter).toContain('[ov0][o1]overlay=x=0:y=0')
    expect(() => exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 2000 }] }], overlays }), sources, new Map())).toThrow(/rendered image/)
  })

  it('plays a sped-up overlay through more of its source in the same screen time', () => {
    const overlays = [{ id: 'b', atMs: 500, durationMs: 1000, box: { x: 0.5, y: 0.25, w: 0.5 }, content: { kind: 'media' as const, sourceId: 'cta', offsetMs: 2000, speed: 4 } }]
    const { filter } = exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 2000 }] }], overlays }), sources, new Map())
    expect(filter).toContain('[1:v]trim=start=2.000000:duration=4.000000,scale=540:-2,format=yuva420p,setpts=(PTS-STARTPTS)/4+0.500000/TB[o0]')
  })

  it('reads transparent WebM overlays with libvpx so their alpha survives', () => {
    const withRail = new Map([...sources, ['rail', { filePath: '/rail.webm', kind: 'video' as const, probe }]])
    const overlays = [{ id: 'r', atMs: 0, durationMs: 1000, box: { x: 0, y: 0, w: 1 }, content: { kind: 'media' as const, sourceId: 'rail', offsetMs: 0 } }]
    const { inputs } = exportPlan(withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 2000 }] }], overlays }), withRail, new Map())
    expect(inputs[1]).toEqual(['-c:v', 'libvpx-vp9', '-i', '/rail.webm'])
  })
})

describe('caption track', () => {
  it('plays each cue image for exactly its time, with blank between, and draws above every overlay', () => {
    const playlist = captionPlaylist([{ atMs: 500, endMs: 1500, text: 'a' }, { atMs: 1500, endMs: 2000, text: 'b' }], 3000, (i) => `cue-${i}.png`, 'blank.png')
    expect(playlist).toBe("ffconcat version 1.0\nfile 'blank.png'\nduration 0.500000\nfile 'cue-0.png'\nduration 1.000000\nfile 'cue-1.png'\nduration 0.500000\nfile 'blank.png'\nduration 1.000000\nfile 'blank.png'\n")
    const edit = withDefaults({ sections: [{ sourceId: 'main', clips: [{ startMs: 0, endMs: 3000 }] }], overlays: [{ id: 'b', atMs: 0, durationMs: 1000, box: { x: 0, y: 0, w: 0.5 }, content: { kind: 'media', sourceId: 'logo', offsetMs: 0 } }] })
    const { inputs, filter } = exportPlan(edit, sources, new Map(), '/tmp/c.ffconcat')
    expect(inputs.at(-1)).toEqual(['-f', 'concat', '-safe', '0', '-i', '/tmp/c.ffconcat'])
    expect(filter).toContain('[2:v]scale=908:-2,format=yuva420p,setpts=PTS-STARTPTS[cap]')
    expect(filter).toContain('[ov0][cap]overlay=x=86:y=1344:eof_action=pass[v]')
  })
})
