import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, parse } from 'node:path'
import type Database from 'better-sqlite3'
import type { IngestProgress } from '../../shared/types'
import { phraseKey } from '../../shared/normalize'
import { run, tool } from '../process'
import { machine, recommendWhisper } from '../models/models'
import { embedBatch } from '../models/ollama'
import { storeEmbeddings } from '../library/db'
import { ensureSpeechHelper, speechTranscribe } from './speech'
import { separateFile, separationAvailable } from './separate'
import { WavReader, clipFeatures, toneTags } from './tone'

const VIDEO = new Set(['.mkv', '.mp4', '.mov', '.m4v', '.avi', '.webm'])
const AUDIO = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus', '.aiff', '.aif', '.wma'])
const MEDIA = new Set([...VIDEO, ...AUDIO])
type Word = { word: string; start: number; end: number; probability: number }
type Candidate = { phrase: string; start: number; end: number; quality: number }
// 8 random bytes (64 bits). The old 3 bytes (~16M) collided within a single file's
// hundreds of clips — UNIQUE constraint failed on clips.id.
const id = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`
export async function hashFile(path: string): Promise<string> {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer)
  return h.digest('hex')
}
export async function scanFolders(folders: string[]): Promise<string[]> {
  const out: string[] = []
  async function walk(p: string) {
    const info = await stat(p)
    if (info.isFile()) {
      if (MEDIA.has(extname(p).toLowerCase())) out.push(p)
      return
    }
    for (const e of await readdir(p, { withFileTypes: true })) {
      const f = join(p, e.name)
      if (e.isDirectory()) await walk(f)
      else if (MEDIA.has(extname(e.name).toLowerCase())) out.push(f)
    }
  }
  for (const f of folders) await walk(f)
  return out.sort()
}
export function cleanSubtitles(raw: string): string[] {
  const blocks = raw.replace(/\r/g, '').split(/\n\n+/)
  const lines = blocks
    .map(b =>
      b
        .split('\n')
        .filter(x => !/^\d+$/.test(x) && !x.includes('-->'))
        .join(' ')
    )
    .map(x =>
      x
        .replace(/<[^>]+>/g, '')
        .replace(/\[[^\]]*]|\([^)]*(music|laugh|door|noise)[^)]*\)/gi, '')
        .replace(/^\s*[A-Z][A-Z ]{1,24}:\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
  const merged: string[] = []
  for (const line of lines) {
    if (merged.length && !/[.!?]$/.test(merged.at(-1)!) && /^[a-z]/.test(line)) merged[merged.length - 1] += ` ${line}`
    else merged.push(line)
  }
  return merged
}
// Bump when segmentation changes: sources cut by an older segmenter are re-cut on the next
// "Tune the library" (whisper.json is cached, so nothing is re-transcribed).
export const SEGMENTER = 3
export interface ImportOptions {
  kind?: 'film' | 'radio' | 'archive'
  title?: string
  origin?: string
  minQuality?: number
  dropMusic?: boolean
}
// Spoken text only: dialogue quote marks are never heard, a phrase can't open on punctuation,
// and a trailing comma or dash just means the speaker carried on.
export const cleanPhrase = (text: string): string =>
  text
    .replace(/["\u201c\u201d\u00ab\u00bb]/g, '')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[\s,;:\-\u2013\u2014]+$/, '')
    .trim()
const hasText = (w: string) => /[\p{L}\p{N}]/u.test(w)
const endsSentence = (w: string) => /[.!?]["'\u201d)\]]*$/.test(w) && !/\.\.\.$/.test(w)
// whisper.cpp offsets are milliseconds (always /1000); API-style words carry seconds in
// start/end. The old per-value ">100 ? /1000 : /1" heuristic turned an early word at e.g.
// 50 ms into 50 s, so a span's start overshot its end and the cut aborted.
// whisper.cpp tokens are sub-word pieces: a token that starts with a space begins a word, any
// other token continues it (" B"+"umble"+"bee", " it"+"'s", "me"+"!"). Joining every token with a
// space produced "it 's" and "b am". An opening quote (' "') starts the word it precedes.
export function flattenWhisper(json: any): Word[] {
  const segments = json.transcription ?? json.segments ?? []
  const time = (w: any) => {
    const off = w.offsets
    return {
      start: off && off.from != null ? Number(off.from) / 1000 : Number(w.start ?? 0),
      end: off && off.to != null ? Number(off.to) / 1000 : Number(w.end ?? 0)
    }
  }
  const words: Word[] = []
  for (const s of segments) {
    let current: Word | null = null
    const pieces = s.tokens
      ? (s.tokens as any[]).map(t => ({
          text: String(t.text ?? ''),
          ...time(t),
          p: Number(t.p ?? 0.8),
          joins: !/^\s/.test(String(t.text ?? ''))
        }))
      : ((s.words ?? []) as any[]).map(w => ({
          text: String(w.word ?? w.text ?? ''),
          ...time(w),
          p: Number(w.probability ?? w.p ?? 0.8),
          joins: false
        }))
    for (const t of pieces) {
      if (/^\s*\[/.test(t.text) || !t.text.trim()) continue
      if (current && t.joins) {
        current.word += t.text.trim()
        current.end = Math.max(current.end, t.end)
        current.probability = Math.min(current.probability, t.p)
        continue
      }
      current = { word: t.text.trim(), start: t.start, end: t.end, probability: t.p }
      words.push(current)
    }
  }
  // A leading quote token opens a word ('"'+'You'): keep the timing of the first real piece.
  return words
    .map(w => ({ ...w, word: w.word.replace(/["\u201c\u201d\u00ab\u00bb]/g, '') }))
    .filter(w => hasText(w.word) && w.end > w.start)
}
// Every 1-8 word span that holds together: confident words, no long pauses, and no sentence
// end inside it (a phrase can end a sentence, never straddle two).
export function candidates(words: Word[]): Candidate[] {
  const best = new Map<string, Candidate[]>()
  for (let i = 0; i < words.length; i++)
    for (let n = 1; n <= 8 && i + n <= words.length; n++) {
      const span = words.slice(i, i + n)
      if (span.slice(0, -1).some(w => endsSentence(w.word))) break
      const start = span[0].start,
        end = span.at(-1)!.end,
        dur = end - start
      if (
        dur <= 0 ||
        dur > 12 ||
        Math.min(...span.map(w => w.probability)) < 0.65 ||
        (n === 1 && (dur < 0.09 || dur > 2)) ||
        span.some((w, j) => j > 0 && w.start - span[j - 1].end > 0.6)
      )
        continue
      const phrase = cleanPhrase(span.map(w => w.word).join(' ')),
        key = phraseKey(phrase)
      if (!key) continue
      const confidence = span.reduce((a, w) => a + w.probability, 0) / n
      const quality = Math.max(0, Math.min(1, 0.72 * confidence + 0.28 * Math.min(1, dur / (n * 0.22))))
      const c = { phrase, start, end, quality }
      const arr = best.get(key) ?? []
      arr.push(c)
      arr.sort((a, b) => b.quality - a.quality)
      best.set(key, arr.slice(0, 3))
    }
  return [...best.values()].flat()
}

type Cue = { text: string; start: number; end: number }
const cueTime = (t: string): number => {
  const m = t.match(/(\d+):(\d+):(\d+)[,.](\d+)/)
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : 0
}
// Parse an SRT/VTT keeping the cue timings (unlike cleanSubtitles, which drops them).
export function parseCues(raw: string): Cue[] {
  const cues: Cue[] = []
  for (const block of raw.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean)
    const ti = lines.findIndex(l => l.includes('-->'))
    if (ti < 0) continue
    const m = lines[ti].match(/(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)/)
    if (!m) continue
    const text = lines
      .slice(ti + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\[[^\]]*]|\([^)]*(?:music|laugh|door|noise|applause)[^)]*\)/gi, '')
      .replace(/^\s*[A-Z][A-Z ]{1,24}:\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    const start = cueTime(m[1]),
      end = cueTime(m[2])
    if (text && end > start) cues.push({ text, start, end })
  }
  return cues
}
// Build clip candidates straight from subtitle cues, no transcription. Short lines keep
// their own cue timing; longer lines split on sentences with proportional timing. The
// cutter's silence-trim and fades clean up the looser boundaries.
export function subtitleCandidates(cues: Cue[]): Candidate[] {
  const best = new Map<string, Candidate[]>()
  const add = (phrase: string, start: number, end: number) => {
    const dur = end - start
    if (dur < 0.12 || dur > 7) return
    const p = cleanPhrase(phrase)
    if (p.split(/\s+/).length > 8) return
    const key = phraseKey(p)
    if (!key) return
    const c = { phrase: p, start, end, quality: 0.7 }
    const arr = best.get(key) ?? []
    arr.push(c)
    arr.sort((a, b) => b.quality - a.quality)
    best.set(key, arr.slice(0, 3))
  }
  for (const cue of cues) {
    const words = cue.text.split(/\s+/).filter(Boolean)
    if (!words.length) continue
    if (words.length <= 8) {
      add(cue.text, cue.start, cue.end)
      continue
    }
    const parts = cue.text
      .split(/(?<=[.!?])\s+/)
      .map(s => s.trim())
      .filter(Boolean)
    const totalChars = parts.reduce((a, p) => a + p.length, 0) || 1
    let t = cue.start
    for (const part of parts) {
      const slice = (cue.end - cue.start) * (part.length / totalChars)
      const start = t
      t += slice
      add(part, start, t)
    }
  }
  return [...best.values()].flat()
}
// Prefer an English subtitle already shipped with the file: a sidecar .srt, then an
// English-tagged embedded stream. Returns '' when none is found.
async function englishSubtitle(file: string, work: string, probe: any, ffmpeg: string): Promise<string> {
  const dir = dirname(file),
    stem = parse(file).name
  for (const name of [`${stem}.en.srt`, `${stem}.eng.srt`, `${stem}.english.srt`, `${stem}.srt`]) {
    try {
      return await readFile(join(dir, name), 'utf8')
    } catch {
      /* not present */
    }
  }
  const sub = (probe.streams || []).find(
    (s: any) =>
      s.codec_type === 'subtitle' && /^en/i.test(String(s.tags?.language ?? s.tags?.LANGUAGE ?? s.tags?.title ?? ''))
  )
  if (sub) {
    try {
      const out = join(work, 'sub.eng.srt')
      await run(ffmpeg, ['-i', file, '-map', `0:${sub.index}`, '-c:s', 'srt', '-y', out])
      return await readFile(out, 'utf8')
    } catch {
      /* extraction failed */
    }
  }
  return ''
}

export class Ingestor {
  private cancelled = new Set<string>()
  private speechHelper: string | null | undefined // undefined = not yet probed
  constructor(
    private db: Database.Database,
    private userData: string,
    private progress: (p: IngestProgress) => void
  ) {}
  cancel(job: string) {
    this.cancelled.add(job)
  }
  // Second-pass ASR: when whisper covered little of the audio, ask the on-device Speech
  // engine and add only the phrases whisper didn't already find. Best effort throughout.
  private async augmentWithSpeech(
    job: string,
    file: string,
    index: number,
    total: number,
    wav: string,
    lang: string | undefined,
    words: Word[],
    dur: number,
    spans: Candidate[]
  ): Promise<Candidate[]> {
    const spoken = words.reduce((a, w) => a + Math.max(0, w.end - w.start), 0)
    const thin = dur > 0 ? spoken / dur < 0.5 : words.length < 8
    if (!thin) return spans
    if (this.speechHelper === undefined) this.speechHelper = await ensureSpeechHelper()
    if (!this.speechHelper) return spans
    this.emit(job, 'align', file, index, total, 50, 'Second-pass transcription')
    const sw = await speechTranscribe(this.speechHelper, wav, lang)
    if (!sw.length) return spans
    const have = new Set(spans.map(c => phraseKey(c.phrase)))
    const missed = candidates(sw).filter(c => {
      const k = phraseKey(c.phrase)
      return k && !have.has(k)
    })
    return missed.length ? [...spans, ...missed] : spans
  }
  // Drop a source cut by an older segmenter so it can be cut again (tags cascade with the clips).
  async removeSource(sourceId: string) {
    const files = this.db.prepare('SELECT file FROM clips WHERE sourceId=?').all(sourceId) as Array<{ file: string }>
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM clips WHERE sourceId=?').run(sourceId)
      this.db.prepare('DELETE FROM sources WHERE id=?').run(sourceId)
    })()
    for (const { file } of files) await rm(file, { force: true })
  }
  // Delivery tags (tone.ts) from the dialogue track before loudness normalisation. Best effort.
  private async tagDelivery(
    job: string,
    file: string,
    index: number,
    total: number,
    ffmpeg: string,
    dialogue: string,
    wav: string,
    clips: Array<{ clipId: string; start: number; end: number; words: number }>
  ) {
    if (!clips.length) return
    try {
      this.emit(job, 'cut', file, index, total, 95, 'Listening for delivery')
      try {
        await stat(wav)
      } catch {
        await run(ffmpeg, ['-i', dialogue, '-ar', '16000', '-ac', '1', '-y', wav])
      }
      const reader = await WavReader.open(wav)
      try {
        const features = []
        for (const c of clips) features.push(clipFeatures(await reader.read(c.start, c.end), c.words, reader.rate))
        const tags = toneTags(features),
          put = this.db.prepare('INSERT OR IGNORE INTO clip_tags VALUES(?,?)')
        this.db.transaction(() => clips.forEach((c, i) => tags[i].forEach(t => put.run(c.clipId, `tone:${t}`))))()
      } finally {
        await reader.close()
      }
    } catch (e) {
      console.warn('delivery tagging failed', e)
    }
  }
  // Import one file outside a user-started job (radio). Progress goes to the log, not Setup.
  async importFile(file: string, opts: ImportOptions): Promise<string | null> {
    return this.one(id('job'), file, 1, 1, opts)
  }
  async start(folders: string[]): Promise<string> {
    const job = id('job')
    void this.batch(job, folders)
    return job
  }
  private emit(
    job: string,
    stage: IngestProgress['stage'],
    file: string,
    index: number,
    total: number,
    pct: number,
    message: string
  ) {
    this.progress({ jobId: job, stage, file, fileIndex: index, fileTotal: total, pct, message })
  }
  private jobs = 0
  get running(): boolean {
    return this.jobs > 0
  }
  private async batch(job: string, folders: string[]) {
    this.jobs++
    try {
      const files = await scanFolders(folders)
      if (!files.length) {
        this.emit(job, 'error', '', 0, 0, 0, 'No media files found in that folder')
        return
      }
      let failed = 0
      for (let i = 0; i < files.length; i++) {
        if (this.cancelled.has(job)) break
        try {
          await this.one(job, files[i], i + 1, files.length)
        } catch (e) {
          failed++
          console.warn('ingest failed for', files[i], e)
        }
      }
      const done = this.cancelled.has(job)
        ? 'Cancelled'
        : failed
          ? `Library ready — ${failed} of ${files.length} file${failed > 1 ? 's' : ''} skipped`
          : 'Library ready'
      this.emit(job, 'done', '', files.length, files.length, 100, done)
    } catch (e) {
      this.emit(job, 'error', '', 0, 0, 0, e instanceof Error ? e.message : String(e))
    } finally {
      this.cancelled.delete(job)
      this.jobs--
    }
  }
  private async one(
    job: string,
    file: string,
    index: number,
    total: number,
    opts: ImportOptions = {}
  ): Promise<string | null> {
    const kind = opts.kind ?? 'film'
    const hash = await hashFile(file),
      existing = this.db.prepare('SELECT id,segmenter FROM sources WHERE hash=?').get(hash) as
        | { id: string; segmenter: number }
        | undefined
    if (existing && existing.segmenter >= SEGMENTER) return existing.id
    if (existing) await this.removeSource(existing.id)
    const ffmpeg = await tool('ffmpeg'),
      ffprobe = await tool('ffprobe')
    if (!ffmpeg || !ffprobe) throw new Error('ffmpeg and ffprobe are required')
    const stem = opts.title ?? parse(file).name,
      sourceId = `s_${phraseKey(stem).replace(/ /g, '-').slice(0, 42) || hash.slice(0, 8)}`,
      work = join(this.userData, 'cache', hash),
      clipDir = join(this.userData, 'clips', sourceId)
    await mkdir(work, { recursive: true })
    await mkdir(clipDir, { recursive: true })
    this.emit(job, 'scan', file, index, total, 3, 'Probing media')
    const probe = JSON.parse(await run(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]))
    const audio = probe.streams
      .filter((s: any) => s.codec_type === 'audio')
      .sort((a: any, b: any) => (b.channels ?? 0) - (a.channels ?? 0))[0]
    if (!audio) throw new Error('No audio stream found')
    const channels = audio.channels ?? 2
    const filter = channels >= 6 ? 'pan=mono|c0=FC' : channels <= 1 ? 'pan=mono|c0=c0' : 'pan=mono|c0=.5*c0+.5*c1'
    const master = join(work, 'master.flac')
    this.emit(job, 'audio', file, index, total, 20, 'Extracting dialogue')
    await run(ffmpeg, ['-i', file, '-map', `0:${audio.index}`, '-af', filter, '-ar', '48000', '-y', master])
    const settings = Object.fromEntries(
      (this.db.prepare('SELECT k,v FROM settings').all() as Array<{ k: string; v: string }>).map(r => [
        r.k,
        JSON.parse(r.v)
      ])
    )
    // Remove score and effects under the dialogue (Settings → Clean up dialogue). Cached per file;
    // any failure falls back to the original track.
    let dialogue = master
    if (settings.cleanDialogue !== false && (await separationAvailable(this.userData))) {
      const cleaned = join(work, 'dialogue.flac')
      try {
        await stat(cleaned)
        dialogue = cleaned
      } catch {
        this.emit(job, 'separate', file, index, total, 22, 'Removing background music')
        try {
          if (
            await separateFile(
              ffmpeg,
              this.userData,
              master,
              `${cleaned}.partial.flac`,
              Number(audio.duration) || Number(probe.format?.duration) || 1,
              pct =>
                this.emit(
                  job,
                  'separate',
                  file,
                  index,
                  total,
                  22 + Math.round(pct * 0.12),
                  `Removing background music · ${pct}%`
                ),
              () => this.cancelled.has(job)
            )
          ) {
            await rename(`${cleaned}.partial.flac`, cleaned)
            dialogue = cleaned
          }
        } catch (e) {
          if (this.cancelled.has(job)) return null
          console.warn('dialogue cleanup failed', e)
        }
      }
    }
    // Radio: a chunk that is mostly music (little left after removing it) isn't worth cutting.
    if (opts.dropMusic && dialogue !== master) {
      const mean = async (f: string) =>
        Number(
          (await run(ffmpeg, ['-i', f, '-af', 'volumedetect', '-f', 'null', '-'])).match(
            /mean_volume:\s*(-?[\d.]+)/
          )?.[1] ?? NaN
        )
      const kept = (await mean(dialogue)) - (await mean(master))
      if (kept < -6) {
        console.log(`[radio] skipped ${stem}: mostly music (${kept.toFixed(1)} dB)`)
        await rm(work, { recursive: true, force: true })
        await rm(clipDir, { recursive: true, force: true })
        return null
      }
    }
    let spans: Candidate[]
    const subtitle = await englishSubtitle(file, work, probe, ffmpeg)
    if (subtitle) {
      this.emit(job, 'subtitles', file, index, total, 45, 'Reading English subtitles')
      spans = subtitleCandidates(parseCues(subtitle))
    } else {
      const whisper = await tool('whisper-cli')
      if (!whisper) throw new Error('whisper-cli is required when no English subtitle is present')
      const wav = join(work, 'whisper.wav')
      await run(ffmpeg, ['-i', dialogue, '-ar', '16000', '-ac', '1', '-y', wav])
      const jsonPath = join(work, 'whisper.json')
      try {
        await stat(jsonPath)
      } catch {
        this.emit(job, 'align', file, index, total, 35, 'Transcribing and aligning')
        const model = settings.whisperModel || recommendWhisper(machine().ramGB)
        const modelPath = join(this.userData, 'models', `ggml-${model}.bin`)
        await run(whisper, ['-m', modelPath, '-l', 'auto', '-f', wav, '-ojf', '-owts', '-of', join(work, 'whisper')])
        await writeFile(jsonPath, await readFile(join(work, 'whisper.json')))
      }
      const wj = JSON.parse(await readFile(jsonPath, 'utf8'))
      const words = flattenWhisper(wj)
      spans = candidates(words)
      const lang = typeof wj?.result?.language === 'string' ? wj.result.language : undefined
      spans = await this.augmentWithSpeech(
        job,
        file,
        index,
        total,
        wav,
        lang,
        words,
        Number(audio.duration) || 0,
        spans
      )
    }
    if (opts.minQuality) spans = spans.filter(c => c.quality >= opts.minQuality!)
    this.emit(job, 'segment', file, index, total, 55, 'Finding clean phrases')
    const sourceGain = (Number.parseInt(hash.slice(0, 2), 16) / 255) * 6 - 3
    const insertSource = this.db.prepare(
      'INSERT INTO sources(id,label,title,era,kind,path,hash,ingestedAt,segmenter) VALUES(?,?,?,?,?,?,?,?,?)'
    )
    const insertClip = this.db.prepare(
      'INSERT INTO clips(id,phrase,phraseKey,dur,sourceId,quality,file) VALUES(?,?,?,?,?,?,?)'
    )
    const rows: Array<[string, Candidate, string]> = []
    for (let i = 0; i < spans.length; i++) {
      if (this.cancelled.has(job)) return null
      const c = spans[i],
        clipId = id('c'),
        out = join(clipDir, `${clipId}.flac`)
      this.emit(
        job,
        'cut',
        file,
        index,
        total,
        60 + Math.round((35 * i) / Math.max(1, spans.length)),
        `Cutting ${i + 1} of ${spans.length}`
      )
      await run(ffmpeg, [
        '-ss',
        String(Math.max(0, c.start - 0.04)),
        '-to',
        String(c.end + 0.04),
        '-i',
        dialogue,
        '-af',
        `silenceremove=start_periods=1:start_duration=0:start_threshold=-48dB:stop_periods=-1:stop_duration=0.04:stop_threshold=-48dB,afade=t=in:d=0.01,afade=t=out:st=${Math.max(0.01, c.end - c.start + 0.068)}:d=0.012,loudnorm=I=${-18 + sourceGain}:TP=-2:LRA=7,asetnsamples=n=4096`,
        '-ar',
        '48000',
        '-ac',
        '1',
        '-y',
        out
      ])
      rows.push([clipId, c, out])
    }
    this.db.transaction(() => {
      insertSource.run(
        sourceId,
        stem.slice(0, 4).toUpperCase(),
        stem,
        0,
        kind,
        opts.origin ?? file,
        hash,
        new Date().toISOString(),
        SEGMENTER
      )
      for (const [clipId, c, out] of rows)
        insertClip.run(clipId, c.phrase, phraseKey(c.phrase), c.end - c.start, sourceId, c.quality, out)
    })()
    await this.tagDelivery(
      job,
      file,
      index,
      total,
      ffmpeg,
      dialogue,
      join(work, 'whisper.wav'),
      rows.map(([clipId, c]) => ({ clipId, start: c.start, end: c.end, words: c.phrase.split(/\s+/).length }))
    )
    // Embed the new phrases for semantic search — best effort (needs ollama + nomic-embed-text).
    try {
      const keys = [...new Set(rows.map(([, c]) => phraseKey(c.phrase)).filter(Boolean))]
      const need = keys.filter(k => !this.db.prepare('SELECT 1 FROM phrase_vec WHERE phraseKey=?').get(k))
      for (let i = 0; i < need.length; i += 32) {
        if (this.cancelled.has(job)) break
        const batch = need.slice(i, i + 32)
        this.emit(job, 'embed', file, index, total, 96, 'Embedding phrases')
        const vecs = await embedBatch(batch)
        storeEmbeddings(
          this.db,
          batch.flatMap((k, j) => (vecs[j] ? [{ phraseKey: k, vec: vecs[j]! }] : []))
        )
      }
    } catch {
      /* embeddings are optional */
    }
    // Radio audio isn't kept beyond its clips.
    if (kind !== 'film') await rm(work, { recursive: true, force: true })
    return sourceId
  }
}
