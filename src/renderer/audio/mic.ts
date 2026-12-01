// Records the microphone while the talk key is held and returns a 16 kHz mono WAV, the format
// whisper expects. Raw samples are kept in memory only.

// Average down to 16 kHz (box filter, enough for speech), mono already.
export function resampleTo16k(input: Float32Array, rate: number): Float32Array {
  if (rate === 16000) return input
  const ratio = rate / 16000,
    out = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio),
      b = Math.max(a + 1, Math.floor((i + 1) * ratio))
    let s = 0
    for (let j = a; j < b && j < input.length; j++) s += input[j]
    out[i] = s / (b - a)
  }
  return out
}

export function wav16k(samples: Float32Array): ArrayBuffer {
  const out = new ArrayBuffer(44 + samples.length * 2),
    v = new DataView(out)
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  str(0, 'RIFF')
  v.setUint32(4, 36 + samples.length * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]))
    v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true)
  }
  return out
}

const MAX_SECONDS = 30

export class MicRecorder {
  private ctx?: AudioContext
  private stream?: MediaStream
  private node?: ScriptProcessorNode
  private chunks: Float32Array[] = []
  private started = 0
  get recording(): boolean {
    return !!this.stream
  }

  async start(): Promise<void> {
    if (this.stream) return
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    })
    this.ctx = new AudioContext()
    this.chunks = []
    this.started = performance.now()
    const src = this.ctx.createMediaStreamSource(this.stream)
    // ScriptProcessor is deprecated but needs no separate worklet file and is fine for a few seconds of capture.
    this.node = this.ctx.createScriptProcessor(4096, 1, 1)
    this.node.onaudioprocess = e => {
      if (performance.now() - this.started < MAX_SECONDS * 1000)
        this.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
    }
    src.connect(this.node)
    this.node.connect(this.ctx.destination)
  }

  // Stops and returns the WAV, or null if the press was too short to be speech.
  async stop(): Promise<ArrayBuffer | null> {
    if (!this.stream || !this.ctx) return null
    const rate = this.ctx.sampleRate
    this.node?.disconnect()
    this.stream.getTracks().forEach(t => t.stop())
    await this.ctx.close()
    this.stream = undefined
    this.ctx = undefined
    this.node = undefined
    const total = this.chunks.reduce((n, c) => n + c.length, 0)
    if (total < rate * 0.3) return null
    const all = new Float32Array(total)
    let o = 0
    for (const c of this.chunks) {
      all.set(c, o)
      o += c.length
    }
    this.chunks = []
    return wav16k(resampleTo16k(all, rate))
  }
}
