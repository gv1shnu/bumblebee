import { describe, expect, it } from 'vitest'
import { clipFeatures, toneTags, yin, type ToneFeatures } from './tone'

const tone = (hz: (t: number) => number, seconds: number, amp = 0.3) => {
  const out = new Float32Array(Math.round(seconds * 16000))
  let phase = 0
  for (let i = 0; i < out.length; i++) {
    phase += (2 * Math.PI * hz(i / 16000)) / 16000
    out[i] = amp * (Math.sin(phase) + 0.4 * Math.sin(2 * phase))
  }
  return out
}

describe('tone analysis', () => {
  it('finds the pitch of a voiced frame', () => {
    expect(yin(tone(() => 180, 0.04))).toBeCloseTo(180, -1)
    expect(yin(new Float32Array(640))).toBe(0)
  })
  it('measures loudness, rate and a rising ending', () => {
    const flat = clipFeatures(
        tone(() => 150, 1),
        4
      )!,
      rising = clipFeatures(
        tone(t => 150 * 2 ** (t * 1.5), 1),
        4
      )!
    expect(flat.rate).toBeCloseTo(4)
    expect(Math.abs(flat.endSlope)).toBeLessThan(1)
    expect(rising.endSlope).toBeGreaterThan(10)
    expect(
      clipFeatures(
        tone(() => 150, 1, 0.6),
        4
      )!.loudness - flat.loudness
    ).toBeCloseTo(6, 0)
  })
  it('tags lines against the rest of the film', () => {
    const base: ToneFeatures = { loudness: -20, pitch: 10, rate: 3, endSlope: 0 }
    const film = Array.from({ length: 20 }, (_, i) => ({ ...base, loudness: -20 + (i % 3), rate: 3 + (i % 2) * 0.3 }))
    film.push({ ...base, loudness: -8, rate: 6 }, { ...base, loudness: -32, rate: 1.5 }, { ...base, endSlope: 9 })
    const tags = toneTags(film)
    expect(tags[20]).toContain('urgent')
    expect(tags[21]).toContain('calm')
    expect(tags[22]).toContain('questioning')
    expect(tags[0]).toEqual([])
  })
})
