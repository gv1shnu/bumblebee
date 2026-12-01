import { phraseKey } from '../../shared/normalize'

// Turning transcripts into clip candidates: whisper's JSON, subtitle files, and the phrase
// rules (which word spans hold together well enough to become a clip). Pure functions, no I/O.

export type Word = { word: string; start: number; end: number; probability: number }
export type Candidate = { phrase: string; start: number; end: number; quality: number }
export type Cue = { text: string; start: number; end: number }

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
