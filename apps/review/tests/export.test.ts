import { describe, expect, it } from 'vitest'
import { exportFilter, wordsFromWhisper } from '../server/media.ts'

const probe = { durationMs: 10_000, fpsNum: 30, fpsDen: 1, hasAudio: true }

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

describe('export filter', () => {
  it('snaps cuts to frames, keeps whole frames, and crossfades audio without losing duration', () => {
    const graph = exportFilter([{ startMs: 0, endMs: 1010 }, { startMs: 2000, endMs: 3000 }], probe)
    expect(graph).toContain("select='gte(t,-0.016667)*lt(t,0.983333)+gte(t,1.983333)*lt(t,2.983333)'")
    expect(graph).toContain('[as0]atrim=start=0.000000:end=1.012000')
    expect(graph).toContain('[as1]atrim=start=2.000000:end=3.000000')
    expect(graph).toContain('[a0][a1]acrossfade=d=0.012')
  })

  it('renders a single clip and video without audio', () => {
    expect(exportFilter([{ startMs: 0, endMs: 1000 }], probe)).toContain('[a0]anull[a]')
    expect(exportFilter([{ startMs: 0, endMs: 1000 }], { ...probe, hasAudio: false })).not.toContain('[0:a]')
  })
})
