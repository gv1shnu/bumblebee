import { afterEach, describe, expect, it } from 'vitest'
import {
  CHAT_MODELS,
  bandwidthGBps,
  benchmarkPrompt,
  calibrationFrom,
  computeTflops,
  estimatePromptTps,
  estimateReplySeconds,
  estimateTps,
  recommendChat,
  setCalibration
} from './recommend'

const pick = (ramGB: number, chip: string, ctx = 4096) => recommendChat(ramGB, chip, ctx).tag
const model = (tag: string) => CHAT_MODELS.find(m => m.tag === tag)!
afterEach(() => setCalibration(null))

describe('chat model recommendation', () => {
  it('reads chip tiers from the brand string', () => {
    expect(bandwidthGBps('Apple M1')).toBe(68)
    expect(bandwidthGBps('Apple M3 Max')).toBe(400)
    expect(bandwidthGBps('Apple M9 Ultra')).toBe(800)
    expect(computeTflops('Apple M2 Pro')).toBe(6.8)
    expect(computeTflops('Apple M9 Max')).toBe(15)
    expect(computeTflops('Intel Core i9')).toBe(2.6)
  })
  it('gives an 8 GB base Mac the small instruct model', () => {
    expect(pick(8, 'Apple M1')).toBe('qwen3:4b-instruct')
  })
  it('keeps a base chip off a dense model it would run too slowly', () => {
    expect(pick(16, 'Apple M1', 8192)).toBe('qwen3:4b-instruct')
  })
  it('steps up with bandwidth and memory', () => {
    expect(pick(16, 'Apple M1 Pro', 8192)).toBe('gemma3:12b')
    expect(pick(32, 'Apple M2', 16384)).toBe('qwen3:30b-instruct')
    expect(pick(256, 'Apple M3 Ultra', 16384)).toBe('qwen3:235b-instruct')
  })
  it('never picks a reasoning model', () => {
    for (const ram of [8, 16, 24, 32, 64, 128, 512])
      expect(pick(ram, 'Apple M4 Max')).not.toMatch(/r1|thinking|^qwen3:\d+b$/)
  })
  it('leaves a 192 GB Mac headroom instead of filling memory with the 235B model', () => {
    expect(pick(192, 'Apple M2 Ultra', 8192)).toBe('qwen3:30b-instruct')
  })
})

describe('reply time estimate', () => {
  it('counts reading the prompt, which dominates on a base chip', () => {
    const m = model('qwen3:4b-instruct'),
      prompt = 1500 / estimatePromptTps(m, 'Apple M1'),
      write = 60 / estimateTps(m, 'Apple M1')
    expect(prompt).toBeGreaterThan(write)
    expect(estimateReplySeconds(m, 'Apple M1')).toBeCloseTo(prompt + write)
  })
  it('a faster preference picks a smaller model', () => {
    expect(recommendChat(16, 'Apple M1 Pro', 8192, { speed: 'fast' }).tag).toBe('qwen3:4b-instruct')
  })
})

describe('disk space', () => {
  it('skips a model that would not fit on disk', () => {
    expect(recommendChat(32, 'Apple M2', 16384, { freeDiskGB: 10 }).tag).toBe('qwen3:4b-instruct')
  })
  it('keeps a model that is already installed even when the disk is full', () => {
    expect(recommendChat(32, 'Apple M2', 16384, { freeDiskGB: 1, installed: ['qwen3:30b-instruct'] }).tag).toBe(
      'qwen3:30b-instruct'
    )
  })
})

describe('calibration from a measured run', () => {
  it('is neutral when the measurement matches the estimate', () => {
    const m = model('gemma3:12b'),
      chip = 'Apple M1 Pro'
    const c = calibrationFrom(m, chip, { promptTps: estimatePromptTps(m, chip), genTps: estimateTps(m, chip) })
    expect(c.prefill).toBeCloseTo(1)
    expect(c.generate).toBeCloseTo(1)
    expect(c.model).toBe('gemma3:12b')
  })
  it('steps down when this Mac turns out slower than estimated', () => {
    setCalibration({ prefill: 0.5, generate: 1 })
    expect(pick(16, 'Apple M1 Pro', 8192)).toBe('qwen3:4b-instruct')
  })
  it('steps up when this Mac turns out faster than estimated', () => {
    setCalibration({ prefill: 2.5, generate: 2.5 })
    expect(pick(16, 'Apple M2', 8192)).toBe('gemma3:12b')
  })
  it('ignores absurd measurements', () => {
    setCalibration({ prefill: 1000, generate: 0 })
    expect(pick(16, 'Apple M1', 8192)).toBe('qwen3:4b-instruct')
  })
  it('benchmarks with a prompt shaped like a real reply prompt', () => {
    expect(benchmarkPrompt().match(/^\d+\. /gm)).toHaveLength(140)
  })
})
