import { describe, expect, it } from 'vitest'
import {
  cut, cutsOf, editedDurationMs, removeClip, split, editedToSource, fullClip, isKept, layout, normalize, parseClips, playableSource, restore,
  sourceToEdited, textIn, tokensOf, trim, wordIndexAt, wordSpan, type Word,
} from '../shared/edl.ts'

const D = 10_000
const words: Word[] = [
  { text: 'so', startMs: 500, endMs: 800 },
  { text: 'um', startMs: 1000, endMs: 1300 },
  { text: 'this', startMs: 1500, endMs: 1800 },
  { text: 'works', startMs: 2000, endMs: 2600 },
  { text: 'great', startMs: 3000, endMs: 3500 },
]
const kept = (clips: ReturnType<typeof fullClip>) => words.filter((w) => isKept(clips, w)).map((w) => w.text).join(' ')

describe('transcript cuts', () => {
  it('cutting a word removes it and the pause after it, splitting the clip', () => {
    const clips = cut(fullClip(D), wordSpan(words, 1, 1), D)
    expect(clips).toEqual([{ startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: D }])
    expect(kept(clips)).toBe('so this works great')
    expect(editedDurationMs(clips)).toBe(D - 500)
  })

  it('a backwards selection cuts the same span', () => {
    expect(wordSpan(words, 3, 1)).toEqual(wordSpan(words, 1, 3))
  })

  it('cutting the last word ends at that word, not the end of the file', () => {
    expect(wordSpan(words, 4, 4)).toEqual({ startMs: 3000, endMs: 3500 })
  })

  it('restoring a cut brings back the words and merges the clips', () => {
    const span = wordSpan(words, 1, 2)
    const clips = restore(cut(fullClip(D), span, D), span, D)
    expect(clips).toEqual(fullClip(D))
    expect(kept(clips)).toBe('so um this works great')
  })

  it('restoring part of a cut restores only those words', () => {
    const clips = restore(cut(fullClip(D), wordSpan(words, 1, 3), D), wordSpan(words, 2, 2), D)
    expect(kept(clips)).toBe('so this great')
  })

  it('lists cuts with the text they removed', () => {
    const clips = cut(cut(fullClip(D), wordSpan(words, 1, 1), D), { startMs: 9000, endMs: D }, D)
    expect(cutsOf(clips, D)).toEqual([{ startMs: 1000, endMs: 1500 }, { startMs: 9000, endMs: D }])
    expect(textIn(words, cutsOf(clips, D)[0]!)).toBe('um')
  })
})

describe('timeline trims', () => {
  const split = [{ startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: 4000 }, { startMs: 6000, endMs: D }]

  it('shrinking an edge cuts the words it passes', () => {
    const clips = trim(split, 1, 'end', 2700, D)
    expect(clips[1]).toEqual({ startMs: 1500, endMs: 2700 })
    expect(kept(clips)).toBe('so this works')
  })

  it('extending an edge reveals cut media and its words', () => {
    const clips = trim(split, 1, 'start', 1100, D)
    expect(clips[1]).toEqual({ startMs: 1100, endMs: 4000 })
    expect(kept(clips)).toBe('so um this works great')
  })

  it('extending into a neighbour stops there and merges', () => {
    expect(trim(split, 1, 'end', 99_999, D)).toEqual([{ startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: D }])
    expect(trim(split, 1, 'start', -5, D)).toEqual([{ startMs: 0, endMs: 4000 }, { startMs: 6000, endMs: D }])
  })

  it('cannot extend past the source', () => {
    expect(trim(split, 2, 'end', D + 5000, D).at(-1)).toEqual({ startMs: 6000, endMs: D })
    expect(trim(split, 0, 'start', -100, D)[0]).toEqual({ startMs: 0, endMs: 1000 })
  })

  it('shrinking a clip to nothing removes it', () => {
    expect(trim(split, 0, 'end', -1, D)).toEqual(split.slice(1))
  })
})

describe('time mapping', () => {
  const clips = [{ startMs: 1000, endMs: 2000 }, { startMs: 5000, endMs: 6000 }]

  it('maps source and edited time both ways', () => {
    expect(sourceToEdited(clips, 1500)).toBe(500)
    expect(sourceToEdited(clips, 5500)).toBe(1500)
    expect(editedToSource(clips, 500)).toBe(1500)
    expect(editedToSource(clips, 1500)).toBe(5500)
    expect(editedToSource(clips, 99_999)).toBe(6000)
  })

  it('a time inside a cut maps to the cut point', () => {
    expect(sourceToEdited(clips, 3000)).toBe(1000)
    expect(sourceToEdited(clips, 0)).toBe(0)
  })

  it('playback skips cuts and stops after the last clip', () => {
    expect(playableSource(clips, 0)).toBe(1000)
    expect(playableSource(clips, 1500)).toBe(1500)
    expect(playableSource(clips, 2000)).toBe(5000)
    expect(playableSource(clips, 6000)).toBeNull()
  })

  it('lays clips end to end', () => {
    expect(layout(clips).map((c) => c.atMs)).toEqual([0, 1000])
  })

  it('finds the word under the playhead', () => {
    expect(wordIndexAt(words, 1100)).toBe(1)
    expect(wordIndexAt(words, 1400)).toBe(1)
    expect(wordIndexAt(words, 100)).toBe(-1)
    expect(wordIndexAt(words, 3600)).toBe(-1)
  })
})

describe('validation', () => {
  it('sorts, merges, clamps, and drops sub-frame clips', () => {
    expect(normalize([{ startMs: 5000, endMs: 12_000 }, { startMs: -10, endMs: 10 }, { startMs: 0, endMs: 3000 }, { startMs: 2500, endMs: 4000 }], D))
      .toEqual([{ startMs: 0, endMs: 4000 }, { startMs: 5000, endMs: D }])
    expect(normalize([{ startMs: 100, endMs: 120 }], D)).toEqual([])
  })

  it('rejects malformed or empty edits', () => {
    expect(() => parseClips('x', D)).toThrow(/array/)
    expect(() => parseClips([{ startMs: 5, endMs: 1 }], D)).toThrow(/startMs < endMs/)
    expect(() => parseClips([{ startMs: D + 1, endMs: D + 2 }], D)).toThrow(/at least one clip/)
  })
})

describe('pause tokens', () => {
  const tokens = tokensOf(words, D)

  it('adds a selectable token for each long pause, including the tail', () => {
    expect(tokens.filter((t) => t.gap).map((t) => [t.startMs, t.endMs])).toEqual([[3500, D]])
    expect(tokensOf([{ text: 'hi', startMs: 900, endMs: 1000 }], 1200)[0]).toMatchObject({ gap: true, text: '0.9s', startMs: 0, endMs: 900 })
  })

  it('cutting a word before a pause keeps the pause', () => {
    const clips = cut(fullClip(D), wordSpan(tokens, 4, 4), D)
    expect(clips).toEqual([{ startMs: 0, endMs: 3000 }, { startMs: 3500, endMs: D }])
    expect(cut(clips, wordSpan(tokens, 5, 5), D)).toEqual([{ startMs: 0, endMs: 3000 }])
  })
})

describe('blade and select tools', () => {
  it('a blade split keeps two touching clips that play as one', () => {
    const clips = split(fullClip(D), 2500)
    expect(clips).toEqual([{ startMs: 0, endMs: 2500 }, { startMs: 2500, endMs: D }])
    expect(cutsOf(clips, D)).toEqual([])
    expect(editedDurationMs(clips)).toBe(D)
    expect(normalize(clips, D)).toEqual(clips)
  })

  it('refuses a split that would leave a sub-frame sliver, or one outside any clip', () => {
    expect(split(fullClip(D), 10)).toEqual(fullClip(D))
    expect(split([{ startMs: 0, endMs: 1000 }], 5000)).toEqual([{ startMs: 0, endMs: 1000 }])
  })

  it('deleting a split clip cuts exactly its media and its words', () => {
    const clips = removeClip(split(split(fullClip(D), 1500), 2900), 1)
    expect(clips).toEqual([{ startMs: 0, endMs: 1500 }, { startMs: 2900, endMs: D }])
    expect(kept(clips)).toBe('so um great')
  })

  it('cutting words inside a split clip leaves the split alone', () => {
    const clips = cut(split(fullClip(D), 5000), wordSpan(words, 1, 1), D)
    expect(clips).toEqual([{ startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: 5000 }, { startMs: 5000, endMs: D }])
  })

  it('restoring a deleted clip heals it into its neighbours', () => {
    const clips = removeClip(split(split(fullClip(D), 1500), 2900), 1)
    expect(restore(clips, { startMs: 1500, endMs: 2900 }, D)).toEqual(fullClip(D))
  })

  it('shrinking one side of a split opens a cut there', () => {
    expect(trim(split(fullClip(D), 5000), 0, 'end', 4000, D)).toEqual([{ startMs: 0, endMs: 4000 }, { startMs: 5000, endMs: D }])
  })
})
