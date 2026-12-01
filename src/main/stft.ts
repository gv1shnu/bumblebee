// FFT and STFT helpers for vocal separation. The MDX-Net models use n_fft 7680, which is not
// a power of two, so DFTs of any size go through Bluestein's algorithm on a power-of-two FFT.

// In-place iterative radix-2 FFT. n must be a power of two.
export class Radix2 {
  private readonly cos: Float64Array
  private readonly sin: Float64Array
  private readonly rev: Uint32Array
  constructor(readonly n: number) {
    if (n & (n - 1)) throw new Error('size must be a power of two')
    this.cos = new Float64Array(n / 2)
    this.sin = new Float64Array(n / 2)
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / n)
      this.sin[i] = Math.sin((-2 * Math.PI * i) / n)
    }
    this.rev = new Uint32Array(n)
    const bits = Math.log2(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
      this.rev[i] = r
    }
  }
  // Forward transform (e^{-i...}). Unnormalised.
  run(re: Float64Array, im: Float64Array): void {
    const n = this.n
    for (let i = 0; i < n; i++) {
      const j = this.rev[i]
      if (j > i) {
        let t = re[i]
        re[i] = re[j]
        re[j] = t
        t = im[i]
        im[i] = im[j]
        im[j] = t
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1,
        step = n / size
      for (let start = 0; start < n; start += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = start + k,
            b = a + half,
            wr = this.cos[t],
            wi = this.sin[t]
          const xr = re[b] * wr - im[b] * wi,
            xi = re[b] * wi + im[b] * wr
          re[b] = re[a] - xr
          im[b] = im[a] - xi
          re[a] += xr
          im[a] += xi
        }
      }
    }
  }
}

// Forward DFT of any size n via Bluestein (chirp-z) on a power-of-two FFT.
export class Dft {
  private readonly fft: Radix2
  private readonly wr: Float64Array
  private readonly wi: Float64Array
  private readonly br: Float64Array
  private readonly bi: Float64Array
  private readonly ar: Float64Array
  private readonly ai: Float64Array
  constructor(readonly n: number) {
    let m = 1
    while (m < 2 * n - 1) m <<= 1
    this.fft = new Radix2(m)
    this.wr = new Float64Array(n)
    this.wi = new Float64Array(n)
    // k² mod 2n keeps the angle small, so large k doesn't lose precision.
    for (let k = 0; k < n; k++) {
      const a = (Math.PI * ((k * k) % (2 * n))) / n
      this.wr[k] = Math.cos(a)
      this.wi[k] = -Math.sin(a)
    }
    this.br = new Float64Array(m)
    this.bi = new Float64Array(m)
    for (let k = 0; k < n; k++) {
      this.br[k] = this.wr[k]
      this.bi[k] = -this.wi[k]
      if (k) {
        this.br[m - k] = this.wr[k]
        this.bi[m - k] = -this.wi[k]
      }
    }
    this.fft.run(this.br, this.bi)
    this.ar = new Float64Array(m)
    this.ai = new Float64Array(m)
  }
  // Transforms re/im (length n) in place.
  run(re: Float64Array, im: Float64Array): void {
    const { n, wr, wi, ar, ai, br, bi } = this,
      m = ar.length
    ar.fill(0)
    ai.fill(0)
    for (let k = 0; k < n; k++) {
      ar[k] = re[k] * wr[k] - im[k] * wi[k]
      ai[k] = re[k] * wi[k] + im[k] * wr[k]
    }
    this.fft.run(ar, ai)
    // Multiply by the chirp's spectrum, then inverse FFT by conjugating around a forward FFT.
    for (let k = 0; k < m; k++) {
      const r = ar[k] * br[k] - ai[k] * bi[k],
        i = ar[k] * bi[k] + ai[k] * br[k]
      ar[k] = r
      ai[k] = -i
    }
    this.fft.run(ar, ai)
    for (let k = 0; k < n; k++) {
      const r = ar[k] / m,
        i = -ai[k] / m
      re[k] = r * wr[k] - i * wi[k]
      im[k] = r * wi[k] + i * wr[k]
    }
  }
  // Inverse DFT, normalised by 1/n.
  inverse(re: Float64Array, im: Float64Array): void {
    for (let k = 0; k < this.n; k++) im[k] = -im[k]
    this.run(re, im)
    for (let k = 0; k < this.n; k++) {
      re[k] /= this.n
      im[k] = -im[k] / this.n
    }
  }
}

export const hann = (n: number): Float64Array =>
  Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n))

// torch.stft(center=True, pad_mode='reflect') of a real signal, keeping the first `bins`
// frequency bins. Two real frames share one complex DFT. Returns re/im as [bin][frame].
export function stft(
  x: Float32Array,
  dft: Dft,
  window: Float64Array,
  hop: number,
  bins: number
): { re: Float32Array; im: Float32Array; frames: number } {
  const n = dft.n,
    half = n / 2,
    frames = 1 + Math.floor(x.length / hop)
  const at = (i: number): number => {
    // reflect padding
    let j = i - half
    while (j < 0 || j >= x.length) j = j < 0 ? -j : 2 * (x.length - 1) - j
    return x[j]
  }
  const re = new Float32Array(bins * frames),
    im = new Float32Array(bins * frames)
  const zr = new Float64Array(n),
    zi = new Float64Array(n)
  for (let t = 0; t < frames; t += 2) {
    const two = t + 1 < frames
    for (let i = 0; i < n; i++) {
      zr[i] = at(t * hop + i) * window[i]
      zi[i] = two ? at((t + 1) * hop + i) * window[i] : 0
    }
    dft.run(zr, zi)
    for (let k = 0; k < bins; k++) {
      const nk = k ? n - k : 0
      // Split Z = A + iB into the spectra of the two real frames.
      re[k * frames + t] = (zr[k] + zr[nk]) / 2
      im[k * frames + t] = (zi[k] - zi[nk]) / 2
      if (two) {
        re[k * frames + t + 1] = (zi[k] + zi[nk]) / 2
        im[k * frames + t + 1] = -(zr[k] - zr[nk]) / 2
      }
    }
  }
  return { re, im, frames }
}

// torch.istft(center=True) for a spectrum given as the first `bins` bins (the rest zero).
// Returns `length` samples.
export function istft(
  re: Float32Array,
  im: Float32Array,
  bins: number,
  frames: number,
  dft: Dft,
  window: Float64Array,
  hop: number,
  length: number
): Float32Array {
  const n = dft.n,
    half = n / 2,
    total = n + hop * (frames - 1)
  const out = new Float64Array(total),
    norm = new Float64Array(total)
  const zr = new Float64Array(n),
    zi = new Float64Array(n)
  // Hermitian spectrum of frame a goes in the real part of the result, frame b in the imaginary part.
  const fill = (t: number, sign: 1 | -1, imagPart: boolean) => {
    for (let k = 0; k < bins; k++) {
      const r = re[k * frames + t],
        i = im[k * frames + t]
      if (!imagPart) {
        zr[k] += r
        zi[k] += i
        if (k && k < n - k) {
          zr[n - k] += r
          zi[n - k] -= i
        }
      } else {
        zr[k] -= i * sign
        zi[k] += r * sign
        if (k && k < n - k) {
          zr[n - k] += i * sign
          zi[n - k] += r * sign
        }
      }
    }
  }
  for (let t = 0; t < frames; t += 2) {
    zr.fill(0)
    zi.fill(0)
    fill(t, 1, false)
    const two = t + 1 < frames
    if (two) fill(t + 1, 1, true)
    dft.inverse(zr, zi)
    for (let i = 0; i < n; i++) {
      const w = window[i],
        p = t * hop + i
      out[p] += zr[i] * w
      norm[p] += w * w
      if (two) {
        out[p + hop] += zi[i] * w
        norm[p + hop] += w * w
      }
    }
  }
  const y = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const p = i + half
    y[i] = norm[p] > 1e-11 ? out[p] / norm[p] : 0
  }
  return y
}
