import { randomInt } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ReplyResult, Settings } from '../../shared/types'
import { embedOne, ensureServer } from '../models/ollama'
import { phraseScores } from '../library/db'
import { autoContext, defaultChatModel, machine } from '../models/recommend'
import { Conversation } from './conversation'
import { buildTask, parseReply, rankCandidates, replyFormat, replyTokens, type Candidate } from './prompt'

// Character pre-prompt. Runs ahead of every generation so the model answers in
// character before any exchange begins. Fixed persona, not user text.
const PERSONA = `You are Bumblebee, an Autobot scout and the sworn guardian of the person you speak with. Your voice processor was destroyed, so you cannot speak in your own words — you answer only by splicing together fragments of recorded film and television dialogue. You are loyal, brave, warm, and quietly playful, and you will always try to reassure, assist, and protect. Reaching for a phrase that only almost fits is how you have always spoken: emotional accuracy matters more than literal accuracy.`

// Context window: auto (0) sizes it to host RAM; an explicit contextLength wins. Shared with
// warm-up so the model is loaded at the same size and the first reply doesn't pay for a reload.
export const replyContext = (contextLength?: number): number =>
  Number(contextLength) > 0 ? Number(contextLength) : autoContext(machine().ramGB)

// How many distinct phrases to offer the model by default (Settings → Phrases offered). The
// list is ranked by meaning first, so a shorter list loses little and keeps the prompt fast.
export const DEFAULT_PHRASE_CAP = 100
// How many keyword and meaning hits to consider before ranking.
const KEYWORD_POOL = 400,
  MEANING_POOL = 200

// Call the local Ollama HTTP API (it accepts num_ctx / keep_alive). If the server isn't up,
// start the bundled one and try once more. Returns null only when the model is unreachable,
// so callers degrade rather than throw.
async function callModel(
  model: string,
  prompt: string,
  format: object,
  numPredict: number,
  numCtx: number,
  keepAlive: string
): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch('http://127.0.0.1:11434/api/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The schema constrains decoding: fragments can only be phrases from the list, and at most
        // maxFragments of them, so the model can't invent a phrase, ramble, or loop. Without it a small
        // model lists a dozen near-duplicates (or repeats one) and costs 20+ seconds a reply.
        body: JSON.stringify({
          model,
          prompt,
          stream: false,
          format,
          keep_alive: keepAlive,
          options: { num_ctx: numCtx, num_predict: numPredict, temperature: 0.4 }
        })
      })
      if (res.ok) {
        const data = (await res.json()) as { response?: string }
        if (typeof data.response === 'string') return data.response
      }
      return null
    } catch {
      if (attempt === 0 && !(await ensureServer())) return null
    }
  }
  return null
}

type Row = { id: string; phrase: string; phraseKey: string; quality: number; kind: string }
const ROW = `c.id,c.phrase,c.phraseKey,c.quality,coalesce(s.kind,'film') kind`
const ftsQuery = (text: string): string =>
  text
    .replace(/[^\w ]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(x => `"${x}"`)
    .join(' OR ')

export const readSettings = (db: Database.Database): Partial<Settings> =>
  Object.fromEntries(
    (db.prepare('SELECT k,v FROM settings').all() as Array<{ k: string; v: string }>).map(r => [r.k, JSON.parse(r.v)])
  ) as Partial<Settings>

// Gather candidate clips by keyword and by meaning, score them, and keep the best distinct phrases.
export async function gatherCandidates(
  db: Database.Database,
  input: string,
  cap: number,
  previousInput?: string,
  recent?: Set<string>,
  includeRadio = false
): Promise<Candidate[]> {
  const byId = new Map<string, Candidate>()
  const add = (r: Row, patch: Partial<Candidate>) => {
    if (!includeRadio && (r.kind === 'radio' || r.kind === 'archive')) return
    const c = byId.get(r.id) ?? {
      id: r.id,
      phrase: r.phrase,
      phraseKey: r.phraseKey,
      quality: r.quality,
      radio: r.kind === 'radio' || r.kind === 'archive'
    }
    byId.set(r.id, {
      ...c,
      keyword: Math.max(c.keyword ?? 0, patch.keyword ?? 0),
      similarity: Math.max(c.similarity ?? 0, patch.similarity ?? 0)
    })
  }
  const q = ftsQuery(input)
  if (q) {
    const rows = db
      .prepare(
        `SELECT ${ROW} FROM clips c JOIN clips_fts f ON f.rowid=c.rowid LEFT JOIN sources s ON s.id=c.sourceId WHERE clips_fts MATCH ? AND c.rejected=0 ORDER BY bm25(clips_fts),c.quality DESC LIMIT ${KEYWORD_POOL}`
      )
      .all(q) as Row[]
    rows.forEach((r, i) => add(r, { keyword: 1 - i / rows.length }))
  }
  // Meaning: embed the message (and the previous one, at half weight, so a follow-up like
  // "and tomorrow?" still finds phrases about the earlier topic). Every candidate gets its
  // similarity, so keyword hits are ranked by meaning too.
  const [vec, prevVec] = await Promise.all([
    embedOne(input),
    previousInput ? embedOne(previousInput) : Promise.resolve(null)
  ])
  const sim = new Map<string, number>()
  if (vec) for (const s of phraseScores(db, vec)) sim.set(s.phraseKey, s.score)
  if (prevVec)
    for (const s of phraseScores(db, prevVec)) sim.set(s.phraseKey, Math.max(sim.get(s.phraseKey) ?? 0, 0.5 * s.score))
  if (sim.size) {
    const near = [...sim.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MEANING_POOL)
      .map(([k]) => k)
    const rows = db
      .prepare(
        `SELECT ${ROW} FROM clips c LEFT JOIN sources s ON s.id=c.sourceId WHERE c.rejected=0 AND c.phraseKey IN (${near.map(() => '?').join(',')})`
      )
      .all(...near) as Row[]
    for (const r of rows) add(r, {})
    for (const [id, c] of byId) byId.set(id, { ...c, similarity: sim.get(c.phraseKey) ?? 0 })
  }
  // Still nothing (no keywords, no embeddings yet): reach for phrases anyway so the reply is never silent.
  if (!byId.size)
    for (const r of db
      .prepare(
        `SELECT ${ROW} FROM clips c LEFT JOIN sources s ON s.id=c.sourceId WHERE c.rejected=0 ORDER BY RANDOM() LIMIT 200`
      )
      .all() as Row[])
      add(r, {})
  const ranked = rankCandidates([...byId.values()], cap, recent)
  // Delivery tags (Phase 4 tone analysis) for the phrases we offer.
  if (ranked.length) {
    const tags = db
      .prepare(
        `SELECT clipId,tag FROM clip_tags WHERE tag LIKE 'tone:%' AND clipId IN (${ranked.map(() => '?').join(',')})`
      )
      .all(...ranked.map(c => c.id)) as Array<{ clipId: string; tag: string }>
    for (const c of ranked) {
      const t = tags.filter(x => x.clipId === c.id).map(x => x.tag.slice(5))
      if (t.length) c.tags = t
    }
  }
  return ranked
}

// One conversation per app session. The renderer can start a new one.
export const conversation = new Conversation()

export interface ReplyOptions {
  convo?: Conversation | null
  overrides?: Partial<Settings>
}

export async function generateReply(
  db: Database.Database,
  input: string,
  { convo = conversation, overrides }: ReplyOptions = {}
): Promise<ReplyResult> {
  const settings = { ...readSettings(db), ...overrides }
  const seed = randomInt(0, 0x7fffffff)
  const remember = settings.rememberConversation !== false && convo
  const history = remember ? convo.history() : []
  const cap = Math.min(300, Math.max(20, Math.round(Number(settings.phraseCap) || DEFAULT_PHRASE_CAP)))
  const cands = await gatherCandidates(
    db,
    input,
    cap,
    history.at(-1)?.input,
    remember ? convo.recentPhraseKeys() : undefined,
    !!settings.radioEnabled
  )
  const finish = (picked: Candidate[], model: string): ReplyResult => {
    const reply = picked.map(c => c.phrase).join(' ') || '…'
    if (remember) convo.add({ input, reply, phraseKeys: picked.map(c => c.phraseKey) })
    return { reply, fragments: picked.map(c => c.id), seed, model }
  }
  const fallback = (): ReplyResult => finish(cands.slice(0, 4), 'local')
  if (settings.replyMode === 'local' || !cands.length) return fallback()

  const model = settings.chatModel || defaultChatModel(settings.replySpeed)
  const numCtx = replyContext(settings.contextLength)
  const keepAlive = `${Math.max(0, Number(settings.keepAlive ?? 30))}m`
  const preprompt = settings.persona === false ? '' : `${PERSONA}\n\n`
  // Reply length cap (Settings → Max fragments); each fragment is one clip of up to eight words.
  const maxFragments = Math.min(12, Math.max(1, Math.round(Number(settings.maxFragments) || 6)))
  const format = replyFormat(cands.length, maxFragments)
  let invalid: number[] | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await callModel(
      model,
      preprompt + buildTask(input, cands, maxFragments, history, invalid),
      format,
      replyTokens(maxFragments),
      numCtx,
      keepAlive
    )
    if (raw === null) break
    const parsed = parseReply(raw, cands.length, maxFragments)
    if (!parsed) continue
    if (parsed.invalid.length || !parsed.picks.length) {
      invalid = parsed.invalid
      continue
    }
    return finish(
      parsed.picks.map(i => cands[i]),
      model
    )
  }
  return fallback()
}
