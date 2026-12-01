// Background-music removal at import. Runs an MDX-Net vocal model (Kim_Vocal_2, ONNX) over the
// dialogue track so whisper hears cleaner speech and clips carry less score and effects.
// Streams the audio through ffmpeg in ~6 second chunks, so memory stays flat for a full film.
// Uses CoreML on Apple silicon when onnxruntime offers it, otherwise the CPU.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { yieldToChat } from '../priority'
import { Dft, hann, istft, stft } from './stft'

export const VOCAL_MODEL = {
  name: 'Kim_Vocal_2',
  file: 'Kim_Vocal_2.onnx',
  sizeMB: 67,
  url: 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx'
}
export const vocalModelPath = (userData: string): string => join(userData, 'models', VOCAL_MODEL.file)
export const hasVocalModel = (userData: string): boolean => existsSync(vocalModelPath(userData))

// Model geometry (from the UVR model table for Kim_Vocal_2).
const RATE = 44100,
  N_FFT = 7680,
  HOP = 1024,
  DIM_F = 3072,
  DIM_T = 256,
  COMPENSATE = 1.009
const CHUNK = HOP * (DIM_T - 1),
  TRIM = N_FFT / 2,
  GEN = CHUNK - 2 * TRIM

type Session = { run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>> }
type Ort = {
  InferenceSession: { create(path: string, opts?: object): Promise<Session> }
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown
}

let ortModule: Promise<Ort | null> | undefined
// onnxruntime-node is optional: without it import carries on with the unseparated audio.
const loadOrt = (): Promise<Ort | null> =>
  (ortModule ??= import('onnxruntime-node').then(m => (m.default ?? m) as unknown as Ort).catch(() => null))

export const runtimeAvailable = async (): Promise<boolean> => !!(await loadOrt())
export const separationAvailable = async (userData: string): Promise<boolean> =>
  hasVocalModel(userData) && !!(await loadOrt())

// Vocals for one CHUNK of mono audio: the model sees it as identical left and right channels,
// and the two output channels are averaged.
export async function separateChunk(
  session: Session,
  ort: Ort,
  x: Float32Array,
  dft: Dft,
  window: Float64Array
): Promise<Float32Array> {
  let energy = 0
  for (let i = 0; i < x.length; i++) energy += x[i] * x[i]
  if (energy / x.length < 1e-8) return new Float32Array(CHUNK) // silence: nothing to separate
  const s = stft(x, dft, window, HOP, DIM_F)
  const plane = DIM_F * DIM_T,
    input = new Float32Array(4 * plane)
  input.set(s.re, 0)
  input.set(s.im, plane)
  input.set(s.re, 2 * plane)
  input.set(s.im, 3 * plane)
  const out = (await session.run({ input: new ort.Tensor('float32', input, [1, 4, DIM_F, DIM_T]) })).output.data
  const re = new Float32Array(plane),
    im = new Float32Array(plane)
  for (let i = 0; i < plane; i++) {
    re[i] = (out[i] + out[2 * plane + i]) / 2
    im[i] = (out[plane + i] + out[3 * plane + i]) / 2
  }
  return istft(re, im, DIM_F, DIM_T, dft, window, HOP, CHUNK)
}

// Writes the separated dialogue of `input` to `output` (flac, 48 kHz mono, like master.flac).
export async function separateFile(
  ffmpeg: string,
  userData: string,
  input: string,
  output: string,
  durationSec: number,
  onProgress: (pct: number) => void,
  cancelled: () => boolean = () => false
): Promise<boolean> {
  const ort = await loadOrt()
  if (!ort || !hasVocalModel(userData)) return false
  const providers = process.platform === 'darwin' ? ['coreml', 'cpu'] : ['cpu']
  const session = await ort.InferenceSession.create(vocalModelPath(userData), { executionProviders: providers }).catch(
    () => ort.InferenceSession.create(vocalModelPath(userData))
  )
  const dft = new Dft(N_FFT),
    window = hann(N_FFT)

  const dec = spawn(ffmpeg, ['-v', 'error', '-i', input, '-f', 'f32le', '-ac', '1', '-ar', String(RATE), '-'])
  const enc = spawn(ffmpeg, [
    '-v',
    'error',
    '-f',
    'f32le',
    '-ar',
    String(RATE),
    '-ac',
    '1',
    '-i',
    '-',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-y',
    output
  ])
  const encDone = new Promise<boolean>(resolve => {
    enc.on('close', code => resolve(code === 0))
    enc.on('error', () => resolve(false))
  })
  const write = (samples: Float32Array) =>
    new Promise<void>(resolve => {
      if (enc.stdin.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))) resolve()
      else enc.stdin.once('drain', () => resolve())
    })

  // The buffer holds padded audio: TRIM zeros, then the signal. Each step consumes GEN
  // samples and needs CHUNK available (2*TRIM of overlap with the next step).
  let buf = new Float32Array(TRIM + CHUNK * 2),
    have = TRIM,
    total = 0,
    emitted = 0,
    carry = Buffer.alloc(0)
  const step = async (final: boolean) => {
    while (have >= CHUNK || (final && emitted < total)) {
      await yieldToChat() // each chunk is ~0.2–0.5 s of work on this thread
      const chunk = buf.slice(0, CHUNK) // zero-padded past `have` at the end of the file
      const vocals = await separateChunk(session, ort, chunk, dft, window)
      const keep = Math.min(GEN, total - emitted),
        part = vocals.subarray(TRIM, TRIM + keep)
      for (let i = 0; i < part.length; i++) part[i] *= COMPENSATE
      await write(part)
      emitted += keep
      buf.copyWithin(0, GEN, Math.max(GEN, have))
      buf.fill(0, Math.max(0, have - GEN))
      have = Math.max(0, have - GEN)
      onProgress(Math.min(99, Math.round((emitted / (durationSec * RATE)) * 100)))
      if (cancelled()) throw new Error('cancelled')
    }
  }
  try {
    for await (const data of dec.stdout as AsyncIterable<Buffer>) {
      const bytes = carry.length ? Buffer.concat([carry, data]) : data,
        n = Math.floor(bytes.length / 4)
      carry = Buffer.from(bytes.subarray(n * 4))
      const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + n * 4))
      if (have + n > buf.length) {
        const next = new Float32Array(Math.max(buf.length * 2, have + n))
        next.set(buf.subarray(0, have))
        buf = next
      }
      buf.set(samples, have)
      have += n
      total += n
      await step(false)
    }
    await step(true)
  } catch (e) {
    dec.kill()
    enc.kill()
    throw e
  }
  enc.stdin.end()
  const ok = await encDone
  onProgress(100)
  return ok
}
