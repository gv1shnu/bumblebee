import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Clip, CorpusStats, Settings, Source, Utterance } from '../../shared/types'

export const DEFAULT_SETTINGS: Settings = {
  mediaFolders: [],
  saveTranscripts: true,
  autoSaveAudio: false,
  exportFolder: '',
  exportFormat: 'wav',
  exportSrt: true,
  filenamePattern: '{date}_{time}_{slug}',
  historyRetention: 'all',
  whisperModel: '',
  chatModel: '',
  replyMode: 'llm',
  contextLength: 0,
  keepAlive: 30,
  persona: true,
  maxFragments: 6,
  replySpeed: 'balanced',
  phraseCap: 100,
  rememberConversation: true,
  talkShortcut: true,
  cleanDialogue: true,
  radioEnabled: false,
  radioArchive: true,
  radioStations: [],
  radioDailyMinutes: 60,
  radioMaxGB: 2
}

export class CorpusDb {
  readonly db: Database.Database
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.migrate()
  }
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,label TEXT,title TEXT,era INT,kind TEXT,path TEXT,hash TEXT UNIQUE,ingestedAt TEXT);
      CREATE TABLE IF NOT EXISTS clips(id TEXT PRIMARY KEY,phrase TEXT,phraseKey TEXT,dur REAL,sourceId TEXT,quality REAL,phones TEXT,file TEXT,rejected INT DEFAULT 0,FOREIGN KEY(sourceId) REFERENCES sources(id));
      CREATE TABLE IF NOT EXISTS clip_tags(clipId TEXT,tag TEXT,PRIMARY KEY(clipId,tag),FOREIGN KEY(clipId) REFERENCES clips(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS phrase_vec(phraseKey TEXT PRIMARY KEY,embedding BLOB);
      CREATE TABLE IF NOT EXISTS utterances(id TEXT PRIMARY KEY,input TEXT,reply TEXT,fragments TEXT,seed INT,model TEXT,createdAt TEXT);
      CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
      CREATE INDEX IF NOT EXISTS idx_clips_phraseKey ON clips(phraseKey);
      CREATE INDEX IF NOT EXISTS idx_clips_sourceId ON clips(sourceId);
      CREATE VIRTUAL TABLE IF NOT EXISTS clips_fts USING fts5(phrase,content='clips',content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS clips_ai AFTER INSERT ON clips BEGIN INSERT INTO clips_fts(rowid,phrase) VALUES(new.rowid,new.phrase); END;
      CREATE TRIGGER IF NOT EXISTS clips_ad AFTER DELETE ON clips BEGIN INSERT INTO clips_fts(clips_fts,rowid,phrase) VALUES('delete',old.rowid,old.phrase); END;
      CREATE TRIGGER IF NOT EXISTS clips_au AFTER UPDATE OF phrase ON clips BEGIN
        INSERT INTO clips_fts(clips_fts,rowid,phrase) VALUES('delete',old.rowid,old.phrase);
        INSERT INTO clips_fts(rowid,phrase) VALUES(new.rowid,new.phrase);
      END;
    `)
    // Which segmenter cut a source's clips (see SEGMENTER in ingest.ts); rows from before this column are version 1.
    try {
      this.db.exec('ALTER TABLE sources ADD COLUMN segmenter INT DEFAULT 1')
    } catch {
      /* already there */
    }
    const put = this.db.prepare('INSERT OR IGNORE INTO settings(k,v) VALUES(?,?)')
    const tx = this.db.transaction(() =>
      Object.entries(DEFAULT_SETTINGS).forEach(([k, v]) => put.run(k, JSON.stringify(v)))
    )
    tx()
    try {
      const vec = require('sqlite-vec') as { getLoadablePath(): string }
      const extensionPath = vec.getLoadablePath().replace('app.asar/', 'app.asar.unpacked/')
      this.db.loadExtension(extensionPath)
    } catch (error) {
      console.warn('Vector extension unavailable; using cosine fallback', error)
    }
  }
  // Start the library over. Settings, models, cached transcripts and phrase embeddings are kept,
  // so re-tuning the same media is quick; reply history goes because it points at the old clips.
  resetLibrary(): void {
    this.db.transaction(() => {
      for (const t of ['clip_tags', 'clips', 'sources', 'utterances']) this.db.prepare(`DELETE FROM ${t}`).run()
    })()
  }
  settings(): Settings {
    const values = { ...DEFAULT_SETTINGS } as Record<string, unknown>
    for (const row of this.db.prepare('SELECT k,v FROM settings').all() as Array<{ k: string; v: string }>)
      values[row.k] = JSON.parse(row.v)
    return values as unknown as Settings
  }
  setSettings(patch: Partial<Settings>): Settings {
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS))
    const stmt = this.db.prepare('INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)')
    this.db.transaction(() =>
      Object.entries(patch).forEach(([k, v]) => {
        if (allowed.has(k) && v !== undefined) stmt.run(k, JSON.stringify(v))
      })
    )()
    return this.settings()
  }
  stats(): CorpusStats {
    const r = this.db
      .prepare(
        `SELECT count(*) clipCount,count(DISTINCT phraseKey) phraseCount,count(DISTINCT sourceId) sourceCount,coalesce(sum(dur),0)/3600 hours FROM clips WHERE rejected=0`
      )
      .get() as CorpusStats
    return r
  }
  sources(): Source[] {
    return this.db.prepare('SELECT id,label,title,era,kind FROM sources ORDER BY title').all() as Source[]
  }
  lookup(keys: string[]): Record<string, Clip[]> {
    if (!keys.length) return {}
    // The user's own library first; radio only when nothing else has the phrase.
    const rows = this.db
      .prepare(
        `SELECT c.id,c.phrase,c.dur,c.sourceId,c.quality,c.phones,c.phraseKey,s.kind FROM clips c LEFT JOIN sources s ON s.id=c.sourceId WHERE c.rejected=0 AND c.phraseKey IN (${keys.map(() => '?').join(',')}) ORDER BY s.kind IN ('radio','archive'),c.quality DESC`
      )
      .all(...keys) as Array<Clip & { phraseKey: string; kind: string | null }>
    return keys.reduce<Record<string, Clip[]>>(
      (out, k) => (
        (out[k] = rows
          .filter(r => r.phraseKey === k)
          .slice(0, 3)
          .map(({ phraseKey: _, kind, ...clip }) =>
            kind === 'radio' || kind === 'archive' ? { ...clip, origin: kind } : clip
          )),
        out
      ),
      {}
    )
  }
  history(limit: number, offset: number): Utterance[] {
    return (
      this.db
        .prepare('SELECT * FROM utterances ORDER BY createdAt DESC LIMIT ? OFFSET ?')
        .all(Math.max(1, Math.min(500, limit)), Math.max(0, offset)) as Array<
        Omit<Utterance, 'fragments'> & { fragments: string }
      >
    ).map(x => ({ ...x, fragments: JSON.parse(x.fragments) }))
  }
}

// --- Phrase embeddings (semantic search) ---------------------------------------------
// Stored as Float32 BLOBs in phrase_vec. Search is brute-force cosine in JS — a few ms
// over thousands of phrases — which also covers the case where sqlite-vec didn't load.

export function storeEmbeddings(db: Database.Database, entries: Array<{ phraseKey: string; vec: number[] }>): void {
  if (!entries.length) return
  const stmt = db.prepare('INSERT OR REPLACE INTO phrase_vec(phraseKey,embedding) VALUES(?,?)')
  db.transaction(() => {
    for (const e of entries) stmt.run(e.phraseKey, Buffer.from(new Float32Array(e.vec).buffer))
  })()
}

export function phrasesNeedingEmbeddings(db: Database.Database, limit: number): string[] {
  return (
    db
      .prepare(
        'SELECT DISTINCT phraseKey FROM clips WHERE rejected=0 AND phraseKey NOT IN (SELECT phraseKey FROM phrase_vec) LIMIT ?'
      )
      .all(limit) as Array<{ phraseKey: string }>
  ).map(r => r.phraseKey)
}

// Cosine similarity of every embedded phrase to the query, best first.
export function phraseScores(db: Database.Database, vec: number[]): Array<{ phraseKey: string; score: number }> {
  const rows = db.prepare('SELECT phraseKey,embedding FROM phrase_vec').all() as Array<{
    phraseKey: string
    embedding: Buffer
  }>
  if (!rows.length) return []
  const q = Float32Array.from(vec)
  let qn = 0
  for (let i = 0; i < q.length; i++) qn += q[i] * q[i]
  qn = Math.sqrt(qn) || 1
  const scored = rows.map(r => {
    const b = r.embedding
    const e = new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4))
    const n = Math.min(e.length, q.length)
    let dot = 0,
      en = 0
    for (let i = 0; i < n; i++) {
      dot += q[i] * e[i]
      en += e[i] * e[i]
    }
    return { phraseKey: r.phraseKey, score: dot / ((Math.sqrt(en) || 1) * qn) }
  })
  return scored.sort((a, b) => b.score - a.score)
}

export function nearestPhraseKeys(db: Database.Database, vec: number[], k: number): string[] {
  return phraseScores(db, vec)
    .slice(0, k)
    .map(s => s.phraseKey)
}
