// Push-to-talk: the renderer records a short 16 kHz mono WAV and hands it here. whisper-cli
// (already installed for import) turns it into text; the on-device macOS Speech helper is the
// fallback. Audio is written to a temp file and deleted straight after.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { machine, recommendWhisper } from '../models/recommend'
import { run, tool } from '../process'
import { ensureSpeechHelper, speechTranscribe } from '../import/speech'

// Whisper prints non-speech as bracketed notes ("[BLANK_AUDIO]", "(wind blowing)", "♪").
export function cleanTranscript(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)|[♪♫]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Smallest installed whisper model first: a spoken message is a few seconds, and the reply
// should start quickly. Falls back to the import model.
const VOICE_MODELS = ['base.en', 'small.en', 'medium.en', 'large-v3']

export async function transcribeVoice(userData: string, wav: ArrayBuffer, importModel?: string): Promise<string> {
  if (wav.byteLength < 44 || wav.byteLength > 50 * 1024 * 1024) throw new Error('Recording is empty or too long')
  const dir = join(userData, 'cache', 'voice')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${randomUUID()}.wav`)
  await writeFile(file, Buffer.from(wav))
  try {
    const whisper = await tool('whisper-cli')
    const models = [...VOICE_MODELS, importModel || recommendWhisper(machine().ramGB)].map(m =>
      join(userData, 'models', `ggml-${m}.bin`)
    )
    const model = models.find(existsSync)
    if (whisper && model) {
      const out = cleanTranscript(await run(whisper, ['-m', model, '-f', file, '-l', 'auto', '-nt', '-np']))
      if (out) return out
    }
    const helper = await ensureSpeechHelper()
    if (helper)
      return cleanTranscript((await speechTranscribe(helper, file, undefined, 30000)).map(w => w.word).join(' '))
    return ''
  } finally {
    await rm(file, { force: true })
  }
}
