// Radio as a fallback vocabulary. Off until the user turns it on in Library → Radio.
// Two kinds of source:
//  - Old-time radio from the Internet Archive, public-domain items only ("archive"). Whole
//    episodes are downloaded and imported like a film.
//  - Live talk and news stations the user picks from Radio Browser ("radio"). Recorded in
//    five-minute chunks within a daily budget, never exported, and deleted after 30 days.
// Both go through the normal import (with dialogue cleanup), with a stricter quality floor and
// music-heavy chunks dropped. Replies prefer the user's own library; radio fills gaps.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { RadioStation, RadioStatus, Settings } from '../../shared/types'
import type { Ingestor } from '../import/ingest'
import { background } from '../priority'
import { run, tool } from '../process'
import { download } from '../models/setup'

const UA = 'BumblebeeRadio/0.1 (+https://github.com/gv1shnu/bumblebee)'
const CHUNK_SECONDS = 300
const KEEP_DAYS = 30
const TICK_MS = 10 * 60_000
export const RADIO_QUALITY_FLOOR = 0.75

const getJson = async <T>(url: string): Promise<T> => {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`)
  return (await res.json()) as T
}

// Radio Browser (community directory of live stations). Talk, news and drama only.
export async function searchStations(query: string): Promise<RadioStation[]> {
  const params = new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: '40' })
  if (query.trim()) params.set('name', query.trim())
  else params.set('tagList', 'talk')
  type Row = {
    stationuuid: string
    name: string
    url_resolved: string
    countrycode?: string
    tags?: string
    codec?: string
  }
  const rows = await getJson<Row[]>(`https://all.api.radio-browser.info/json/stations/search?${params}`)
  return rows
    .filter(r => r.url_resolved && /^https?:\/\//.test(r.url_resolved))
    .map(r => ({ id: r.stationuuid, name: r.name.trim(), url: r.url_resolved, country: r.countrycode, tags: r.tags }))
}

// Public-domain old-time radio on the Internet Archive.
export const ARCHIVE_QUERY = 'collection:(oldtimeradio) AND mediatype:(audio) AND licenseurl:(*publicdomain*)'
export async function archiveItems(): Promise<Array<{ id: string; title: string }>> {
  const params = new URLSearchParams({ q: ARCHIVE_QUERY, rows: '200', output: 'json' })
  params.append('fl[]', 'identifier')
  params.append('fl[]', 'title')
  params.append('fl[]', 'licenseurl')
  params.append('sort[]', 'downloads desc')
  const data = await getJson<{
    response: { docs: Array<{ identifier: string; title?: string; licenseurl?: string }> }
  }>(`https://archive.org/advancedsearch.php?${params}`)
  return data.response.docs
    .filter(d => /publicdomain/i.test(d.licenseurl ?? ''))
    .map(d => ({ id: d.identifier, title: d.title ?? d.identifier }))
}
export async function archiveEpisodes(id: string): Promise<Array<{ key: string; name: string; url: string }>> {
  const meta = await getJson<{ metadata?: { licenseurl?: string }; files?: Array<{ name: string; format?: string }> }>(
    `https://archive.org/metadata/${encodeURIComponent(id)}`
  )
  if (!/publicdomain/i.test(meta.metadata?.licenseurl ?? '')) return []
  return (meta.files ?? [])
    .filter(f => /\.mp3$/i.test(f.name) && /mp3/i.test(f.format ?? ''))
    .map(f => ({
      key: `${id}/${f.name}`,
      name: f.name.replace(/\.mp3$/i, '').replace(/[_-]+/g, ' '),
      url: `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split('/').map(encodeURIComponent).join('/')}`
    }))
}

interface State {
  day: string
  seconds: number
  cursor: number
  done: string[]
  lastRecorded?: string
  lastError?: string
}

export class RadioCollector {
  private timer?: NodeJS.Timeout
  private busy?: string
  private readonly dir: string
  constructor(
    private readonly db: Database.Database,
    userData: string,
    private readonly ingestor: Ingestor,
    private readonly settings: () => Settings,
    private readonly userImporting: () => boolean = () => false
  ) {
    this.dir = join(userData, 'radio')
  }

  start(): void {
    if (!this.timer) {
      // Collection is background work: it steps aside whenever chat is busy (priority.ts).
      this.timer = setInterval(() => void background(() => this.tick()), TICK_MS)
      setTimeout(() => void background(() => this.tick()), 60_000)
    }
  }
  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  private async state(): Promise<State> {
    const today = new Date().toISOString().slice(0, 10)
    let s: State = { day: today, seconds: 0, cursor: 0, done: [] }
    try {
      s = { ...s, ...JSON.parse(await readFile(join(this.dir, 'state.json'), 'utf8')) }
    } catch {
      /* first run */
    }
    if (s.day !== today) {
      s.day = today
      s.seconds = 0
    }
    return s
  }
  private async save(s: State): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    await writeFile(join(this.dir, 'state.json'), JSON.stringify(s))
  }

  async status(): Promise<RadioStatus> {
    const s = await this.state(),
      cfg = this.settings()
    const r = this.db
      .prepare(
        `SELECT count(DISTINCT s.id) sources,count(c.id) clips FROM sources s LEFT JOIN clips c ON c.sourceId=s.id AND c.rejected=0 WHERE s.kind IN ('radio','archive')`
      )
      .get() as { sources: number; clips: number }
    return {
      enabled: !!cfg.radioEnabled,
      todayMinutes: Math.round(s.seconds / 60),
      budgetMinutes: cfg.radioDailyMinutes,
      storageMB: Math.round((await this.storageBytes()) / 1048576),
      capMB: Math.round(cfg.radioMaxGB * 1024),
      sources: r.sources,
      clips: r.clips,
      busy: this.busy,
      lastRecorded: s.lastRecorded,
      lastError: s.lastError
    }
  }

  private radioSources(): Array<{ id: string; ingestedAt: string; kind: string }> {
    return this.db
      .prepare(`SELECT id,ingestedAt,kind FROM sources WHERE kind IN ('radio','archive') ORDER BY ingestedAt`)
      .all() as Array<{ id: string; ingestedAt: string; kind: string }>
  }
  private async storageBytes(): Promise<number> {
    const files = this.db
      .prepare(`SELECT c.file FROM clips c JOIN sources s ON s.id=c.sourceId WHERE s.kind IN ('radio','archive')`)
      .all() as Array<{ file: string }>
    let total = 0
    for (const f of files)
      try {
        total += (await stat(f.file)).size
      } catch {
        /* gone */
      }
    return total
  }

  // Live recordings expire after 30 days; then the oldest radio goes until under the storage cap.
  async expire(): Promise<void> {
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400_000).toISOString()
    for (const s of this.radioSources())
      if (s.kind === 'radio' && s.ingestedAt < cutoff) await this.ingestor.removeSource(s.id)
    const cap = this.settings().radioMaxGB * 1024 ** 3
    for (const s of this.radioSources()) {
      if ((await this.storageBytes()) <= cap) break
      await this.ingestor.removeSource(s.id)
    }
  }

  // Station idents and adverts repeat; dialogue rarely does. A phrase of four or more words
  // heard in three or more recordings of the same station is rejected.
  rejectRepeats(origin: string): number {
    return this.db
      .prepare(
        `UPDATE clips SET rejected=1 WHERE rejected=0 AND sourceId IN (SELECT id FROM sources WHERE path=?) AND phraseKey IN (
      SELECT c.phraseKey FROM clips c JOIN sources s ON s.id=c.sourceId WHERE s.path=? AND length(c.phraseKey)-length(replace(c.phraseKey,' ',''))>=3
      GROUP BY c.phraseKey HAVING count(DISTINCT c.sourceId)>=3)`
      )
      .run(origin, origin).changes
  }

  // One unit of collection: a five-minute chunk of the next live station, or the next archive episode.
  async tick(force = false): Promise<void> {
    const cfg = this.settings()
    if (this.busy || (!cfg.radioEnabled && !force) || this.userImporting()) return
    const s = await this.state()
    try {
      await this.expire()
      if (s.seconds >= cfg.radioDailyMinutes * 60 && !force) return
      const targets: Array<RadioStation | 'archive'> = [
        ...(cfg.radioStations ?? []),
        ...(cfg.radioArchive !== false ? ['archive' as const] : [])
      ]
      if (!targets.length) return
      const target = targets[s.cursor % targets.length]
      s.cursor++
      const ffmpeg = await tool('ffmpeg'),
        ffprobe = await tool('ffprobe')
      if (!ffmpeg || !ffprobe) throw new Error('ffmpeg is missing')
      const incoming = join(this.dir, 'incoming')
      await mkdir(incoming, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      let file: string, title: string, origin: string, kind: 'radio' | 'archive'
      if (target === 'archive') {
        const ep = await this.nextEpisode(s.done)
        if (!ep) return
        this.busy = `downloading ${ep.name}`
        file = join(incoming, `archive-${stamp}.mp3`)
        await download(ep.url, file, () => {})
        s.done.push(ep.key)
        title = ep.name
        origin = `archive:${ep.key}`
        kind = 'archive'
      } else {
        this.busy = `recording ${target.name}`
        file = join(incoming, `live-${stamp}.flac`)
        await run(
          ffmpeg,
          [
            '-v',
            'error',
            '-user_agent',
            UA,
            '-rw_timeout',
            '15000000',
            '-reconnect',
            '1',
            '-reconnect_streamed',
            '1',
            '-reconnect_delay_max',
            '5',
            '-t',
            String(CHUNK_SECONDS),
            '-i',
            target.url,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '48000',
            '-y',
            file
          ],
          undefined,
          { live: true }
        )
        title = `${target.name} · ${new Date().toLocaleString()}`
        origin = `radio:${target.id}`
        kind = 'radio'
      }
      const seconds =
        Number(
          (await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])).trim()
        ) || 0
      s.seconds += seconds
      this.busy = `importing ${title}`
      try {
        const sourceId = await this.ingestor.importFile(file, {
          kind,
          title,
          origin,
          minQuality: RADIO_QUALITY_FLOOR,
          dropMusic: true
        })
        if (sourceId && kind === 'radio') this.rejectRepeats(origin)
      } finally {
        await rm(file, { force: true })
      }
      s.lastRecorded = new Date().toISOString()
      s.lastError = undefined
    } catch (e) {
      s.lastError = e instanceof Error ? e.message : String(e)
      console.warn('radio:', s.lastError)
    } finally {
      this.busy = undefined
      await this.save(s)
    }
  }

  private async nextEpisode(done: string[]): Promise<{ key: string; name: string; url: string } | null> {
    const seen = new Set(done)
    for (const item of await archiveItems()) {
      if (seen.has(`${item.id}/*`)) continue
      const eps = await archiveEpisodes(item.id)
      const ep = eps.find(e => !seen.has(e.key))
      if (ep) return ep
      done.push(`${item.id}/*`) // every episode taken
    }
    return null
  }

  async clear(): Promise<void> {
    for (const s of this.radioSources()) await this.ingestor.removeSource(s.id)
    if (existsSync(this.dir)) await rm(join(this.dir, 'incoming'), { recursive: true, force: true })
  }
}
