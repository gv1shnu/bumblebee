// The import pipeline ("Tune the library"): media file → dialogue track → (music removed) →
// transcript → clip candidates → one short .flac per phrase → delivery tags → embeddings.
// Each step below is a method of Ingestor, called in order from importOne().
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, extname, join, parse } from 'node:path'
import type Database from 'better-sqlite3'
import type { IngestProgress } from '../../shared/types'
import { phraseKey } from '../../shared/normalize'
import { yieldToChat } from '../priority'
import { run, tool } from '../process'
import { machine, recommendWhisper } from '../models/recommend'
import { embedBatch } from '../models/ollama'
import { storeEmbeddings } from '../library/db'
import { ensureSpeechHelper, speechTranscribe } from './speech'
import { separateFile, separationAvailable } from './separate'
import { WavReader, clipFeatures, toneTags } from './tone'
import { candidates, flattenWhisper, parseCues, subtitleCandidates, type Candidate, type Word } from './transcript'

const VIDEO = new Set(['.mkv', '.mp4', '.mov', '.m4v', '.avi', '.webm'])
const AUDIO = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus', '.aiff', '.aif', '.wma'])
const MEDIA = new Set([...VIDEO, ...AUDIO])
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

// One file being imported, for progress reporting.
interface Job {
  id: string
  file: string
  index: number
  total: number
}

// The files of one import, under userData/cache/<hash> (work) and userData/clips/<source> (clips).
interface Paths {
  work: string
  clipDir: string
  master: string
  whisperWav: string
}

export class Ingestor {
  private cancelled = new Set<string>()
  private speechHelper: string | null | undefined // undefined = not yet probed
  private jobs = 0

  constructor(
    private db: Database.Database,
    private userData: string,
    private progress: (p: IngestProgress) => void
  ) {}

  get running(): boolean {
    return this.jobs > 0
  }

  // Import every media file in the folders. Returns a job id for progress and cancel.
  async start(folders: string[]): Promise<string> {
    const job = id('job')
    void this.batch(job, folders)
    return job
  }

  cancel(job: string) {
    this.cancelled.add(job)
  }

  // Import one file outside a user-started job (radio). Progress goes to this importer's own callback.
  async importFile(file: string, opts: ImportOptions): Promise<string | null> {
    return this.importOne({ id: id('job'), file, index: 1, total: 1 }, opts)
  }

  // Delete a source and its clip files (tags cascade with the clips).
  async removeSource(sourceId: string) {
    const files = this.db.prepare('SELECT file FROM clips WHERE sourceId=?').all(sourceId) as Array<{ file: string }>
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM clips WHERE sourceId=?').run(sourceId)
      this.db.prepare('DELETE FROM sources WHERE id=?').run(sourceId)
    })()
    for (const { file } of files) await rm(file, { force: true })
  }

  private emit(job: Job, stage: IngestProgress['stage'], pct: number, message: string) {
    this.progress({ jobId: job.id, stage, file: job.file, fileIndex: job.index, fileTotal: job.total, pct, message })
  }

  private isCancelled(job: Job): boolean {
    return this.cancelled.has(job.id)
  }

  private async batch(jobId: string, folders: string[]) {
    this.jobs++
    const report = (stage: IngestProgress['stage'], n: number, message: string) =>
      this.progress({ jobId, stage, file: '', fileIndex: n, fileTotal: n, pct: stage === 'done' ? 100 : 0, message })
    try {
      const files = await scanFolders(folders)
      if (!files.length) return report('error', 0, 'No media files found in that folder')
      let failed = 0
      for (let i = 0; i < files.length; i++) {
        if (this.cancelled.has(jobId)) break
        try {
          await this.importOne({ id: jobId, file: files[i], index: i + 1, total: files.length })
        } catch (e) {
          failed++
          console.warn('ingest failed for', files[i], e)
        }
      }
      const done = this.cancelled.has(jobId)
        ? 'Cancelled'
        : failed
          ? `Library ready — ${failed} of ${files.length} file${failed > 1 ? 's' : ''} skipped`
          : 'Library ready'
      report('done', files.length, done)
    } catch (e) {
      report('error', 0, e instanceof Error ? e.message : String(e))
    } finally {
      this.cancelled.delete(jobId)
      this.jobs--
    }
  }

  // The whole pipeline for one file. Returns the source id, or null when skipped or cancelled.
  private async importOne(job: Job, opts: ImportOptions = {}): Promise<string | null> {
    const kind = opts.kind ?? 'film'
    const hash = await hashFile(job.file)
    const existing = this.db.prepare('SELECT id,segmenter FROM sources WHERE hash=?').get(hash) as
      | { id: string; segmenter: number }
      | undefined
    if (existing && existing.segmenter >= SEGMENTER) return existing.id
    if (existing) await this.removeSource(existing.id)

    const ffmpeg = await tool('ffmpeg'),
      ffprobe = await tool('ffprobe')
    if (!ffmpeg || !ffprobe) throw new Error('ffmpeg and ffprobe are required')
    const title = opts.title ?? parse(job.file).name
    const sourceId = `s_${phraseKey(title).replace(/ /g, '-').slice(0, 42) || hash.slice(0, 8)}`
    const work = join(this.userData, 'cache', hash)
    const paths: Paths = {
      work,
      clipDir: join(this.userData, 'clips', sourceId),
      master: join(work, 'master.flac'),
      whisperWav: join(work, 'whisper.wav')
    }
    await mkdir(paths.work, { recursive: true })
    await mkdir(paths.clipDir, { recursive: true })
    const settings = this.settings()

    // 1. Dialogue track
    this.emit(job, 'scan', 3, 'Probing media')
    const probe = JSON.parse(
      await run(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', job.file])
    )
    const audio = await this.extractDialogue(job, ffmpeg, probe, paths.master)
    const duration = Number(audio.duration) || Number(probe.format?.duration) || 0

    // 2. Music removal
    await yieldToChat()
    let dialogue = paths.master
    if (settings.cleanDialogue !== false && (await separationAvailable(this.userData))) {
      const cleaned = await this.removeMusic(job, ffmpeg, paths, duration)
      if (cleaned === 'cancelled') return null
      dialogue = cleaned ?? paths.master
    }
    if (opts.dropMusic && dialogue !== paths.master && (await isMostlyMusic(ffmpeg, dialogue, paths.master))) {
      console.log(`[radio] skipped ${title}: mostly music`)
      await rm(paths.work, { recursive: true, force: true })
      await rm(paths.clipDir, { recursive: true, force: true })
      return null
    }

    // 3. Text and phrase candidates
    await yieldToChat()
    let spans = await this.findPhrases(
      job,
      ffmpeg,
      probe,
      paths,
      dialogue,
      settings.whisperModel,
      Number(audio.duration) || 0
    )
    if (opts.minQuality) spans = spans.filter(c => c.quality >= opts.minQuality!)

    // 4. Clips
    this.emit(job, 'segment', 55, 'Finding clean phrases')
    const clips = await this.cutClips(job, ffmpeg, dialogue, paths.clipDir, spans, hash)
    if (!clips) return null
    this.saveSource(sourceId, title, kind, opts.origin ?? job.file, hash, clips)

    // 5. Delivery tags and search embeddings (both best effort)
    await this.tagDelivery(job, ffmpeg, dialogue, paths.whisperWav, clips)
    await this.embedPhrases(job, clips)

    // Radio audio isn't kept beyond its clips.
    if (kind !== 'film') await rm(paths.work, { recursive: true, force: true })
    return sourceId
  }

  private settings(): Record<string, any> {
    const rows = this.db.prepare('SELECT k,v FROM settings').all() as Array<{ k: string; v: string }>
    return Object.fromEntries(rows.map(r => [r.k, JSON.parse(r.v)]))
  }

  // The dialogue as a 48 kHz mono master: the centre channel of 5.1, a downmix otherwise.
  private async extractDialogue(job: Job, ffmpeg: string, probe: any, master: string): Promise<any> {
    const audio = probe.streams
      .filter((s: any) => s.codec_type === 'audio')
      .sort((a: any, b: any) => (b.channels ?? 0) - (a.channels ?? 0))[0]
    if (!audio) throw new Error('No audio stream found')
    const channels = audio.channels ?? 2
    const filter = channels >= 6 ? 'pan=mono|c0=FC' : channels <= 1 ? 'pan=mono|c0=c0' : 'pan=mono|c0=.5*c0+.5*c1'
    this.emit(job, 'audio', 20, 'Extracting dialogue')
    await run(ffmpeg, ['-i', job.file, '-map', `0:${audio.index}`, '-af', filter, '-ar', '48000', '-y', master])
    return audio
  }

  // Settings → Clean up dialogue: strip score and effects (separate.ts). Cached per file.
  // Returns the cleaned track, or undefined to fall back to the original.
  private async removeMusic(
    job: Job,
    ffmpeg: string,
    paths: Paths,
    duration: number
  ): Promise<string | undefined | 'cancelled'> {
    const cleaned = join(paths.work, 'dialogue.flac')
    if (await exists(cleaned)) return cleaned
    this.emit(job, 'separate', 22, 'Removing background music')
    const partial = `${cleaned}.partial.flac`
    try {
      const ok = await separateFile(
        ffmpeg,
        this.userData,
        paths.master,
        partial,
        duration || 1,
        pct => this.emit(job, 'separate', 22 + Math.round(pct * 0.12), `Removing background music · ${pct}%`),
        () => this.isCancelled(job)
      )
      if (!ok) return undefined
      await rename(partial, cleaned)
      return cleaned
    } catch (e) {
      if (this.isCancelled(job)) return 'cancelled'
      console.warn('dialogue cleanup failed', e)
      return undefined
    }
  }

  // An English subtitle when the file has one; otherwise whisper (cached), plus the macOS
  // Speech recogniser when whisper heard little.
  private async findPhrases(
    job: Job,
    ffmpeg: string,
    probe: any,
    paths: Paths,
    dialogue: string,
    whisperModel: string | undefined,
    duration: number
  ): Promise<Candidate[]> {
    const subtitle = await englishSubtitle(job.file, paths.work, probe, ffmpeg)
    if (subtitle) {
      this.emit(job, 'subtitles', 45, 'Reading English subtitles')
      return subtitleCandidates(parseCues(subtitle))
    }
    const whisper = await tool('whisper-cli')
    if (!whisper) throw new Error('whisper-cli is required when no English subtitle is present')
    await run(ffmpeg, ['-i', dialogue, '-ar', '16000', '-ac', '1', '-y', paths.whisperWav])
    const jsonPath = join(paths.work, 'whisper.json')
    if (!(await exists(jsonPath))) {
      this.emit(job, 'align', 35, 'Transcribing and aligning')
      const model = whisperModel || recommendWhisper(machine().ramGB)
      const modelPath = join(this.userData, 'models', `ggml-${model}.bin`)
      const outBase = join(paths.work, 'whisper')
      await run(whisper, ['-m', modelPath, '-l', 'auto', '-f', paths.whisperWav, '-ojf', '-owts', '-of', outBase])
    }
    const wj = JSON.parse(await readFile(jsonPath, 'utf8'))
    const words = flattenWhisper(wj)
    const lang = typeof wj?.result?.language === 'string' ? wj.result.language : undefined
    return this.augmentWithSpeech(job, paths.whisperWav, lang, words, duration, candidates(words))
  }

  // Second-pass ASR: when whisper covered little of the audio, ask the on-device Speech
  // engine and add only the phrases whisper didn't already find. Best effort throughout.
  private async augmentWithSpeech(
    job: Job,
    wav: string,
    lang: string | undefined,
    words: Word[],
    duration: number,
    spans: Candidate[]
  ): Promise<Candidate[]> {
    const spoken = words.reduce((a, w) => a + Math.max(0, w.end - w.start), 0)
    const thin = duration > 0 ? spoken / duration < 0.5 : words.length < 8
    if (!thin) return spans
    if (this.speechHelper === undefined) this.speechHelper = await ensureSpeechHelper()
    if (!this.speechHelper) return spans
    this.emit(job, 'align', 50, 'Second-pass transcription')
    const sw = await speechTranscribe(this.speechHelper, wav, lang)
    if (!sw.length) return spans
    const have = new Set(spans.map(c => phraseKey(c.phrase)))
    const missed = candidates(sw).filter(c => {
      const k = phraseKey(c.phrase)
      return k && !have.has(k)
    })
    return missed.length ? [...spans, ...missed] : spans
  }

  // Cut one .flac per phrase: trimmed silence, 10/12 ms fades, loudness normalised per source
  // (with a small per-source offset, so sources stay distinguishable). Null when cancelled.
  private async cutClips(
    job: Job,
    ffmpeg: string,
    dialogue: string,
    clipDir: string,
    spans: Candidate[],
    hash: string
  ): Promise<CutClip[] | null> {
    const sourceGain = (Number.parseInt(hash.slice(0, 2), 16) / 255) * 6 - 3
    const clips: CutClip[] = []
    for (let i = 0; i < spans.length; i++) {
      await yieldToChat()
      if (this.isCancelled(job)) return null
      const c = spans[i],
        clipId = id('c'),
        out = join(clipDir, `${clipId}.flac`)
      this.emit(
        job,
        'cut',
        60 + Math.round((35 * i) / Math.max(1, spans.length)),
        `Cutting ${i + 1} of ${spans.length}`
      )
      const fadeOut = Math.max(0.01, c.end - c.start + 0.068)
      const filters = [
        'silenceremove=start_periods=1:start_duration=0:start_threshold=-48dB:stop_periods=-1:stop_duration=0.04:stop_threshold=-48dB',
        'afade=t=in:d=0.01',
        `afade=t=out:st=${fadeOut}:d=0.012`,
        `loudnorm=I=${-18 + sourceGain}:TP=-2:LRA=7`,
        'asetnsamples=n=4096'
      ]
      const from = String(Math.max(0, c.start - 0.04)),
        to = String(c.end + 0.04)
      await run(ffmpeg, [
        '-ss',
        from,
        '-to',
        to,
        '-i',
        dialogue,
        '-af',
        filters.join(','),
        '-ar',
        '48000',
        '-ac',
        '1',
        '-y',
        out
      ])
      clips.push({ clipId, candidate: c, file: out })
    }
    return clips
  }

  private saveSource(sourceId: string, title: string, kind: string, origin: string, hash: string, clips: CutClip[]) {
    const insertSource = this.db.prepare(
      'INSERT INTO sources(id,label,title,era,kind,path,hash,ingestedAt,segmenter) VALUES(?,?,?,?,?,?,?,?,?)'
    )
    const insertClip = this.db.prepare(
      'INSERT INTO clips(id,phrase,phraseKey,dur,sourceId,quality,file) VALUES(?,?,?,?,?,?,?)'
    )
    const label = title.slice(0, 4).toUpperCase()
    this.db.transaction(() => {
      insertSource.run(sourceId, label, title, 0, kind, origin, hash, new Date().toISOString(), SEGMENTER)
      for (const { clipId, candidate: c, file } of clips)
        insertClip.run(clipId, c.phrase, phraseKey(c.phrase), c.end - c.start, sourceId, c.quality, file)
    })()
  }

  // Delivery tags (tone.ts) from the dialogue track before loudness normalisation. Best effort.
  private async tagDelivery(job: Job, ffmpeg: string, dialogue: string, wav: string, clips: CutClip[]) {
    if (!clips.length) return
    try {
      this.emit(job, 'cut', 95, 'Listening for delivery')
      if (!(await exists(wav))) await run(ffmpeg, ['-i', dialogue, '-ar', '16000', '-ac', '1', '-y', wav])
      const reader = await WavReader.open(wav)
      try {
        const features = []
        for (const { candidate: c } of clips) {
          await yieldToChat()
          features.push(clipFeatures(await reader.read(c.start, c.end), c.phrase.split(/\s+/).length, reader.rate))
        }
        const tags = toneTags(features)
        const put = this.db.prepare('INSERT OR IGNORE INTO clip_tags VALUES(?,?)')
        this.db.transaction(() => clips.forEach((c, i) => tags[i].forEach(t => put.run(c.clipId, `tone:${t}`))))()
      } finally {
        await reader.close()
      }
    } catch (e) {
      console.warn('delivery tagging failed', e)
    }
  }

  // Embed the new phrases for search by meaning. Best effort (needs Ollama + nomic-embed-text).
  private async embedPhrases(job: Job, clips: CutClip[]) {
    try {
      const keys = [...new Set(clips.map(({ candidate }) => phraseKey(candidate.phrase)).filter(Boolean))]
      const need = keys.filter(k => !this.db.prepare('SELECT 1 FROM phrase_vec WHERE phraseKey=?').get(k))
      for (let i = 0; i < need.length; i += 32) {
        await yieldToChat()
        if (this.isCancelled(job)) break
        const batch = need.slice(i, i + 32)
        this.emit(job, 'embed', 96, 'Embedding phrases')
        const vecs = await embedBatch(batch)
        storeEmbeddings(
          this.db,
          batch.flatMap((k, j) => (vecs[j] ? [{ phraseKey: k, vec: vecs[j]! }] : []))
        )
      }
    } catch {
      /* embeddings are optional */
    }
  }
}

interface CutClip {
  clipId: string
  candidate: Candidate
  file: string
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false
  )

// Radio: a piece that is mostly music (little left after removing it) isn't worth cutting.
async function isMostlyMusic(ffmpeg: string, dialogue: string, master: string): Promise<boolean> {
  const mean = async (f: string) =>
    Number(
      (await run(ffmpeg, ['-i', f, '-af', 'volumedetect', '-f', 'null', '-'])).match(
        /mean_volume:\s*(-?[\d.]+)/
      )?.[1] ?? NaN
    )
  return (await mean(dialogue)) - (await mean(master)) < -6
}
