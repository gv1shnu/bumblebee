import { describe, expect, it, vi } from 'vitest'

vi.mock('./process', () => ({
  findBinary: vi.fn(async () => null),
  tool: vi.fn(async () => null),
  run: vi.fn()
}))
vi.mock('./ollama', () => ({
  ollamaBinary: vi.fn(async () => '/unavailable/ollama'),
  ensureServer: vi.fn(async () => { throw new Error('Unavailable') }),
  installedModels: vi.fn()
}))

import { detect } from './setup'

describe('setup detection', () => {
  it('returns machine information when Ollama cannot start', async () => {
    const info = await detect('/nonexistent/bumblebee-test')
    expect(info.ollamaModels).toEqual([])
    expect(info.hasOllama).toBe(true)
  })
})
