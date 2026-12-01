import { describe, expect, it } from 'vitest'
import { Dft, hann, istft, stft } from './stft'

const naive = (re: number[], im: number[]) =>
  re.map((_, k) =>
    re.reduce(
      (acc, _, j) => {
        const a = (-2 * Math.PI * k * j) / re.length
        return [acc[0] + re[j] * Math.cos(a) - im[j] * Math.sin(a), acc[1] + re[j] * Math.sin(a) + im[j] * Math.cos(a)]
      },
      [0, 0]
    )
  )

describe('dft of any size', () => {
  it('matches a direct DFT for a non power-of-two size', () => {
    const n = 30,
      re = Array.from({ length: n }, (_, i) => Math.sin(i * 1.3) + i / 7),
      im = Array.from({ length: n }, (_, i) => Math.cos(i * 0.4))
    const want = naive(re, im),
      r = Float64Array.from(re),
      m = Float64Array.from(im)
    new Dft(n).run(r, m)
    want.forEach(([wr, wi], k) => {
      expect(r[k]).toBeCloseTo(wr, 8)
      expect(m[k]).toBeCloseTo(wi, 8)
    })
    new Dft(n).inverse(r, m)
    re.forEach((x, i) => expect(r[i]).toBeCloseTo(x, 8))
  })
  it('stft keeps the bins of a direct transform and istft gives the signal back', () => {
    const n = 24,
      hop = 6,
      x = Float32Array.from({ length: 120 }, (_, i) => Math.sin(i * 0.37) * 0.6 + Math.sin(i * 1.9) * 0.2)
    const dft = new Dft(n),
      w = hann(n),
      s = stft(x, dft, w, hop, n / 2 + 1)
    expect(s.frames).toBe(21)
    // frame 3 starts at 3*hop - n/2 = 6 in the signal: no padding involved
    const frame = Array.from({ length: n }, (_, i) => x[3 * hop - n / 2 + i] * w[i]),
      want = naive(
        frame,
        frame.map(() => 0)
      )
    for (let k = 0; k <= n / 2; k++) {
      expect(s.re[k * s.frames + 3]).toBeCloseTo(want[k][0], 4)
      expect(s.im[k * s.frames + 3]).toBeCloseTo(want[k][1], 4)
    }
    const y = istft(s.re, s.im, n / 2 + 1, s.frames, dft, w, hop, x.length)
    x.forEach((v, i) => expect(y[i]).toBeCloseTo(v, 4))
  })
})
