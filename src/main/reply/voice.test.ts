import { describe, expect, it } from 'vitest'
import { cleanTranscript } from './voice'
import { resampleTo16k, wav16k } from '../../renderer/audio/mic'

describe('push-to-talk', () => {
  it('drops whisper non-speech notes', () => {
    expect(cleanTranscript(' [BLANK_AUDIO]\n hello there (wind blowing) ♪ ')).toBe('hello there')
  })
  it('resamples 48 kHz to 16 kHz and writes a valid WAV header', () => {
    const s = resampleTo16k(new Float32Array(48000).fill(0.5), 48000)
    expect(s.length).toBe(16000)
    expect(s[100]).toBeCloseTo(0.5)
    const w = new DataView(wav16k(s))
    expect(w.getUint32(24, true)).toBe(16000)
    expect(w.getUint32(40, true)).toBe(32000)
    expect(w.byteLength).toBe(44 + 32000)
  })
})
