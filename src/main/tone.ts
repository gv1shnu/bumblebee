// Delivery tags for clips: how a line is said, not what it says. Measured at import from the
// dialogue track (before loudness normalisation) and compared with the rest of the same film,
// so a quiet film's shouting still reads as loud. Stored in clip_tags as "tone:<tag>" and
// shown to the reply model next to the phrase, e.g. "12. I'm on it [urgent]".
import { open } from 'node:fs/promises'

export interface ToneFeatures {
  loudness: number
  pitch: number
  rate: number
  endSlope: number
}

const RATE = 16000

// YIN fundamental frequency of one frame, or 0 when unvoiced. 70–400 Hz covers speech.
export function yin(frame: Float32Array, rate = RATE, threshold = 0.15): number {
  const minLag = Math.floor(rate / 400),
    maxLag = Math.min(Math.floor(rate / 70), Math.floor(frame.length / 2)),
    w = frame.length - maxLag
  const cmnd = new Float64Array(maxLag + 2).fill(1)
  let run = 0
  for (let lag = 1; lag <= maxLag; lag++) {
    let d = 0
    for (let i = 0; i < w; i++) {
      const x = frame[i] - frame[i + lag]
      d += x * x
    }
    run += d
    cmnd[lag] = run ? (d * lag) / run : 1
  }
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (cmnd[lag] >= threshold) continue
    while (lag < maxLag && cmnd[lag + 1] < cmnd[lag]) lag++
    // Parabolic interpolation around the dip.
    const a = cmnd[lag - 1],
      b = cmnd[lag],
      c = cmnd[lag + 1],
      den = a - 2 * b + c
    return rate / (lag + (den ? Math.max(-1, Math.min(1, (a - c) / (2 * den))) : 0))
  }
  return 0
}

const semitones = (hz: number): number => 12 * Math.log2(hz / 100)

// Loudness (dB of active frames), median pitch (semitones re 100 Hz), speaking rate (words a
// second) and the pitch slope over the last stretch of voicing (semitones a second; rising
// endings sound like questions).
export function clipFeatures(samples: Float32Array, words: number, rate = RATE): ToneFeatures | null {
  const frame = Math.round(0.04 * rate),
    hop = Math.round(0.01 * rate)
  if (samples.length < frame) return null
  const dbs: number[] = [],
    pitch: Array<{ t: number; st: number }> = []
  for (let i = 0; i + frame <= samples.length; i += hop) {
    const f = samples.subarray(i, i + frame)
    let e = 0
    for (let j = 0; j < f.length; j++) e += f[j] * f[j]
    const db = 10 * Math.log10(e / f.length + 1e-12)
    if (db < -55) continue
    dbs.push(db)
    const hz = yin(f, rate)
    if (hz) pitch.push({ t: i / rate, st: semitones(hz) })
  }
  if (!dbs.length) return null
  const sorted = pitch.map(p => p.st).sort((a, b) => a - b)
  const tail = pitch.slice(Math.floor(pitch.length * 0.7))
  let endSlope = 0
  if (tail.length >= 4) {
    const mt = tail.reduce((s, p) => s + p.t, 0) / tail.length,
      ms = tail.reduce((s, p) => s + p.st, 0) / tail.length
    const num = tail.reduce((s, p) => s + (p.t - mt) * (p.st - ms), 0),
      den = tail.reduce((s, p) => s + (p.t - mt) ** 2, 0)
    endSlope = den ? num / den : 0
  }
  return {
    loudness: dbs.reduce((a, b) => a + b, 0) / dbs.length,
    pitch: sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN,
    rate: words / (samples.length / rate),
    endSlope
  }
}

const zScores = (xs: number[]): number[] => {
  const ok = xs.filter(Number.isFinite)
  if (ok.length < 8) return xs.map(() => 0)
  const m = ok.reduce((a, b) => a + b, 0) / ok.length,
    sd = Math.sqrt(ok.reduce((a, b) => a + (b - m) ** 2, 0) / ok.length) || 1
  return xs.map(x => (Number.isFinite(x) ? (x - m) / sd : 0))
}

// Rule-based tags from z-scores within one source. At most two per clip, most telling first.
export function toneTags(features: Array<ToneFeatures | null>): string[][] {
  const pick = (k: keyof ToneFeatures) => zScores(features.map(f => (f ? f[k] : NaN)))
  const loud = pick('loudness'),
    high = pick('pitch'),
    fast = pick('rate')
  return features.map((f, i) => {
    if (!f) return []
    const t: string[] = []
    if (loud[i] > 1 && fast[i] > 0.8) t.push('urgent')
    else if (loud[i] > 0.8 && high[i] > 1) t.push('excited')
    else if (loud[i] < -0.8 && fast[i] < -0.5) t.push('calm')
    if (f.endSlope > 6) t.push('questioning')
    if (!t.length) {
      if (loud[i] > 1.3) t.push('loud')
      else if (loud[i] < -1.3) t.push('quiet')
      if (fast[i] > 1.3) t.push('fast')
      else if (fast[i] < -1.3) t.push('slow')
    }
    return t.slice(0, 2)
  })
}

// Reads [start, end) seconds of a 16-bit mono PCM WAV (as written for whisper) without loading the file.
export class WavReader {
  private constructor(
    private readonly fh: Awaited<ReturnType<typeof open>>,
    private readonly dataStart: number,
    private readonly dataBytes: number,
    readonly rate: number
  ) {}
  static async open(path: string): Promise<WavReader> {
    const fh = await open(path, 'r'),
      head = Buffer.alloc(4096)
    await fh.read(head, 0, head.length, 0)
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      await fh.close()
      throw new Error('not a wav file')
    }
    let p = 12,
      rate = RATE
    while (p + 8 <= head.length) {
      const id = head.toString('ascii', p, p + 4),
        size = head.readUInt32LE(p + 4)
      if (id === 'fmt ') rate = head.readUInt32LE(p + 12)
      if (id === 'data') return new WavReader(fh, p + 8, size, rate)
      p += 8 + size + (size & 1)
    }
    await fh.close()
    throw new Error('wav data not found')
  }
  async read(start: number, end: number): Promise<Float32Array> {
    const a = Math.max(0, Math.floor(start * this.rate)) * 2,
      b = Math.min(this.dataBytes, Math.ceil(end * this.rate) * 2)
    if (b <= a) return new Float32Array(0)
    const buf = Buffer.alloc(b - a)
    await this.fh.read(buf, 0, buf.length, this.dataStart + a)
    const out = new Float32Array(buf.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2) / 32768
    return out
  }
  close(): Promise<void> {
    return this.fh.close()
  }
}
