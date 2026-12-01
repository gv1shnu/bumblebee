import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { join } from 'node:path'

// Picks the reply model for this Mac the way llmfit does: a model must fit in the memory the
// GPU can actually use, answer a whole reply (reading the prompt and writing the fragments) in
// seconds, and among those the best one wins. Speeds start as estimates from the chip and are
// corrected by a measured run on this Mac (benchmarkChat, after install). Only non-reasoning instruct models are listed — thinking models spend minutes on
// hidden reasoning before a reply that only needs ~20 tokens.

export interface ChatModel {
  tag: string
  sizeGB: number // download / weights on disk
  activeGB: number // weights read per token (lower than sizeGB for mixture-of-experts)
  kvGBPer4k: number // KV cache at 4096 tokens of context
}

// Best first. Each tier is a real step up in quality, so more capable hardware gets a better model.
export const CHAT_MODELS: ChatModel[] = [
  { tag: 'qwen3:235b-instruct', sizeGB: 142.2, activeGB: 13.5, kvGBPer4k: 0.8 },
  { tag: 'qwen3:30b-instruct', sizeGB: 18.6, activeGB: 2.0, kvGBPer4k: 0.4 },
  { tag: 'gemma3:12b', sizeGB: 8.2, activeGB: 8.2, kvGBPer4k: 0.4 },
  { tag: 'qwen3:4b-instruct', sizeGB: 2.5, activeGB: 2.5, kvGBPer4k: 0.6 },
  { tag: 'llama3.2:3b', sizeGB: 2.0, activeGB: 2.0, kvGBPer4k: 0.45 },
  { tag: 'gemma3:1b', sizeGB: 0.8, activeGB: 0.8, kvGBPer4k: 0.1 }
]
export const EMBED_MODEL = 'nomic-embed-text'

// Memory bandwidth (GB/s) by chip; token generation is bandwidth-bound.
const BANDWIDTH: Record<string, number> = {
  M1: 68,
  'M1 Pro': 200,
  'M1 Max': 400,
  'M1 Ultra': 800,
  M2: 100,
  'M2 Pro': 200,
  'M2 Max': 400,
  'M2 Ultra': 800,
  M3: 100,
  'M3 Pro': 150,
  'M3 Max': 400,
  'M3 Ultra': 819,
  M4: 120,
  'M4 Pro': 273,
  'M4 Max': 546,
  M5: 153
}
// Peak GPU compute (FP32 TFLOPS, approximate, top GPU configuration of each chip). Reading the
// prompt is compute-bound, unlike writing the reply, so it needs its own table.
const COMPUTE: Record<string, number> = {
  M1: 2.6,
  'M1 Pro': 5.2,
  'M1 Max': 10.4,
  'M1 Ultra': 21,
  M2: 3.6,
  'M2 Pro': 6.8,
  'M2 Max': 13.6,
  'M2 Ultra': 27.2,
  M3: 4.1,
  'M3 Pro': 7.4,
  'M3 Max': 16.4,
  'M3 Ultra': 28.4,
  M4: 4.3,
  'M4 Pro': 9.2,
  'M4 Max': 18.4
}

const chipTier = (chip: string): { key: string; tier: string } | null => {
  const m = chip.match(/\b(M\d+)(?:\s+(Pro|Max|Ultra))?\b/)
  return m ? { key: m[2] ? `${m[1]} ${m[2]}` : m[1], tier: m[2] ?? '' } : null
}
export function bandwidthGBps(chip: string): number {
  const c = chipTier(chip)
  if (!c) return 68
  return BANDWIDTH[c.key] ?? ({ Pro: 200, Max: 400, Ultra: 800 } as Record<string, number>)[c.tier] ?? 100
}
export function computeTflops(chip: string): number {
  const c = chipTier(chip)
  if (!c) return 2.6
  return COMPUTE[c.key] ?? ({ Pro: 7, Max: 15, Ultra: 27 } as Record<string, number>)[c.tier] ?? 4
}

// macOS lets Metal wire about two thirds of unified memory on smaller Macs, three quarters on larger.
export const gpuBudgetGB = (ramGB: number): number => ramGB * (ramGB > 36 ? 0.75 : 2 / 3)

// Fraction of peak bandwidth llama.cpp reaches in practice (measured ~11 tok/s for a 2.5 GB model on an M1).
const EFFICIENCY = 0.4
// Fraction of peak compute reached while reading a prompt, and bytes per weight at Q4_K_M.
const PREFILL_EFFICIENCY = 0.5
const BYTES_PER_PARAM = 0.6
const OVERHEAD_GB = 1
// Free disk to keep after a download, so a pull never fills the drive.
const DISK_MARGIN_GB = 2

// A reply prompt is the persona and instructions (~300 tokens) plus up to PHRASE_CAP numbered
// phrases (~8 tokens each); the answer is a short JSON list of fragments.
export const REPLY_PROMPT_TOKENS = 1500
export const REPLY_OUTPUT_TOKENS = 60

// How long a reply may take on this Mac before a smaller model is preferred. Reading the prompt
// usually takes longer than writing the reply, so this is a total, not a tokens/s floor.
export const REPLY_SECONDS = { fast: 8, balanced: 25 } as const
export type ReplySpeed = keyof typeof REPLY_SECONDS

// Measured speed on this Mac divided by the estimate, from benchmarkChat() after install. 1 = estimate was right.
export interface SpeedCalibration {
  prefill: number
  generate: number
  chip?: string
  model?: string
  measuredAt?: string
}
const NEUTRAL: SpeedCalibration = { prefill: 1, generate: 1 }
let calibration: SpeedCalibration = NEUTRAL
const clampScale = (x: number): number => (Number.isFinite(x) && x > 0 ? Math.min(4, Math.max(0.25, x)) : 1)
export function setCalibration(c: SpeedCalibration | null): void {
  calibration = c ? { ...c, prefill: clampScale(c.prefill), generate: clampScale(c.generate) } : NEUTRAL
}
export const getCalibration = (): SpeedCalibration => calibration

export const loadedGB = (m: ChatModel, ctx: number): number => m.sizeGB + (m.kvGBPer4k * ctx) / 4096 + OVERHEAD_GB
export const estimateTps = (m: ChatModel, chip: string, cal: SpeedCalibration = calibration): number =>
  ((bandwidthGBps(chip) * EFFICIENCY) / m.activeGB) * cal.generate
// Prompt tokens per second: each token costs about 2 FLOPs per active weight.
export const estimatePromptTps = (m: ChatModel, chip: string, cal: SpeedCalibration = calibration): number =>
  ((computeTflops(chip) * 1e12 * PREFILL_EFFICIENCY) / (((2 * m.activeGB) / BYTES_PER_PARAM) * 1e9)) * cal.prefill
export const estimateReplySeconds = (m: ChatModel, chip: string, cal: SpeedCalibration = calibration): number =>
  REPLY_PROMPT_TOKENS / estimatePromptTps(m, chip, cal) + REPLY_OUTPUT_TOKENS / estimateTps(m, chip, cal)

export interface RecommendOptions {
  speed?: ReplySpeed
  freeDiskGB?: number // skip models that don't fit on disk, unless already installed
  installed?: string[]
  calibration?: SpeedCalibration
}

export function recommendChat(ramGB: number, chip: string, ctx: number, opts: RecommendOptions = {}): ChatModel {
  const budget = gpuBudgetGB(ramGB),
    limit = REPLY_SECONDS[opts.speed ?? 'balanced'],
    cal = opts.calibration ?? calibration
  const fitsDisk = (m: ChatModel): boolean =>
    opts.freeDiskGB === undefined || !!opts.installed?.includes(m.tag) || m.sizeGB + DISK_MARGIN_GB <= opts.freeDiskGB
  return (
    CHAT_MODELS.find(m => loadedGB(m, ctx) <= budget && fitsDisk(m) && estimateReplySeconds(m, chip, cal) <= limit) ??
    CHAT_MODELS[CHAT_MODELS.length - 1]
  )
}

// Turn a measured run into a calibration: how far off the estimate was for this model on this chip.
export function calibrationFrom(
  m: ChatModel,
  chip: string,
  measured: { promptTps: number; genTps: number }
): SpeedCalibration {
  return {
    prefill: clampScale(measured.promptTps / estimatePromptTps(m, chip, NEUTRAL)),
    generate: clampScale(measured.genTps / estimateTps(m, chip, NEUTRAL)),
    chip,
    model: m.tag,
    measuredAt: new Date().toISOString()
  }
}

// A prompt the size and shape of a real reply prompt, for benchmarkChat().
export const benchmarkPrompt = (): string => {
  const lines = [
    'we have to go',
    'I am on it',
    'not today',
    'trust me',
    'what was that',
    'hold on',
    'right behind you',
    'you did it'
  ]
  const phrases = Array.from({ length: 140 }, (_, i) => `${i + 1}. ${lines.at(i % lines.length)} ${i}`)
  return `You can only speak by splicing fragments of recorded dialogue. Pick one to six numbers from the list. Reply with JSON only: {"fragments":[...]}\nINPUT: are you okay?\nAVAILABLE PHRASES:\n${phrases.join('\n')}`
}

// Calibration is stored next to the app's data and only trusted on the chip it was measured on.
const calibrationPath = (userData: string): string => join(userData, 'speed-calibration.json')
export function loadCalibration(userData: string): SpeedCalibration | null {
  try {
    const c = JSON.parse(readFileSync(calibrationPath(userData), 'utf8')) as SpeedCalibration
    if (c.chip && c.chip !== machine().chip) return null
    setCalibration(c)
    return getCalibration()
  } catch {
    return null
  }
}
export function saveCalibration(userData: string, c: SpeedCalibration): void {
  try {
    mkdirSync(userData, { recursive: true })
    writeFileSync(calibrationPath(userData), JSON.stringify(c, null, 2))
  } catch {
    /* best effort */
  }
  setCalibration(c)
}

// The prompt is bounded (persona + at most PHRASE_CAP phrases ≈ a couple thousand tokens), so a
// huge window just wastes load time and memory. Scale modestly with RAM.
export const autoContext = (ramGB: number): number => (ramGB >= 16 ? 8192 : ramGB >= 8 ? 4096 : 2048)
export const recommendWhisper = (ramGB: number): string =>
  ramGB >= 32 ? 'large-v3' : ramGB >= 16 ? 'medium.en' : ramGB >= 8 ? 'small.en' : 'base.en'
export const WHISPER_SIZES: Record<string, string> = {
  'large-v3': '3.1 GB',
  'medium.en': '1.5 GB',
  'small.en': '488 MB',
  'base.en': '148 MB'
}

export const machine = (): { ramGB: number; chip: string } => ({
  ramGB: Math.round(totalmem() / 1073741824),
  chip: cpus()[0]?.model ?? ''
})
// What the app and the installer both use when the user hasn't chosen: the same answer everywhere.
export const defaultChatModel = (speed: ReplySpeed = 'balanced'): string => {
  const m = machine()
  return recommendChat(m.ramGB, m.chip, autoContext(m.ramGB), { speed }).tag
}
